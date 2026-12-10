import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { hash, open, seal, inboxAad } from '../src/managed/crypto'
import { ids, seed, seedInbox, betaEnv } from './fixtures'
import { openPendingOAuth } from '../src/managed/auth'
import { saveUatSheetGrant, stopUatSheet, syncUatSheet, uatSheetStatus } from '../src/managed/uat-sheets'
import type { Auth, ManagedEnv } from '../src/managed/types'

let runtime: ManagedEnv, auth: Auth
let grid: string[][], calls: Request[], failWrite: boolean, failCreate: boolean, creates: number
const spreadsheetId = 'synthetic_uat_sheet_' + 'a'.repeat(25)
const provider = vi.fn<typeof fetch>()
beforeEach(async () => {
  auth = await seed('draft_only')
  runtime = { ...(await betaEnv()), OPERATOR_USER_HASHES: JSON.stringify([await hash('owner@example.test')]) }
  grid = [['案件ID']]
  calls = []
  failWrite = false
  failCreate = false
  creates = 0
  provider.mockReset().mockImplementation(async (input, init) => {
    const r = new Request(input, init),
      u = new URL(r.url)
    calls.push(r.clone())
    if (u.href === 'https://oauth2.googleapis.com/token') return Response.json({ access_token: 'synthetic-uat-access' })
    expect(u.origin).toBe('https://sheets.googleapis.com')
    expect(r.headers.get('authorization')).toBe('Bearer synthetic-uat-access')
    if (u.pathname === '/v4/spreadsheets') {
      creates++
      if (failCreate) throw Error('synthetic-response-lost')
      return Response.json({ spreadsheetId })
    }
    if (r.method === 'GET') return Response.json({ values: grid.map(row => row.slice(0, 1)) })
    const body = (await r.json()) as { valueInputOption: string; data: { range: string; values: string[][] }[] }
    expect(body.valueInputOption).toBe('RAW')
    for (const entry of body.data) {
      const at = Number(entry.range.match(/!A(\d+):M\d+$/)![1]) - 1
      grid[at] = [...entry.values[0], ...(grid[at]?.slice(13) ?? [])]
    }
    // Simulate Google committing a write but the response being lost.
    if (failWrite) return new Response(null, { status: 503 })
    return Response.json({ totalUpdatedCells: body.data.length * 13 })
  })
  vi.stubGlobal('fetch', provider)
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
async function request(path: string, method = 'GET', body?: unknown, config = runtime, viewer = false, csrf = true) {
  return worker.fetch(
    new Request(runtime.APP_ORIGIN + path, {
      method,
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: runtime.APP_ORIGIN,
        ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    config,
  )
}
async function connect() {
  await saveUatSheetGrant(runtime, auth, 'synthetic-uat-refresh')
  await syncUatSheet(runtime, ids.tenant)
}
async function inquiry(status: 'draft_only' | 'review' = 'draft_only', id = ids.item) {
  const content = await seedInbox(status, id, id, Date.now() + 10)
  content.draft = '=SUM(1,2) is literal text'
  content.replyTo = 'private-relay@example.test'
  content.body = 'PRIVATE RAW MAIL BODY THAT MUST NOT BE EXPORTED'
  await env.DB.prepare('UPDATE inbox SET content_cipher=?,urgent=? WHERE id=?')
    .bind(
      await seal(runtime, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id }), content),
      status === 'review' ? 1 : 0,
      id,
    )
    .run()
}
it('offers a separate per-file write consent only to the UAT operator owner, with CSRF', async () => {
  const r = await request('/api/uat-sheet/connect', 'POST', {})
  expect(r.status).toBe(200)
  const u = new URL(((await r.json()) as { authorizationUrl: string }).authorizationUrl)
  expect(u.searchParams.get('scope')).toBe('openid email https://www.googleapis.com/auth/drive.file')
  const browser = r.headers.get('set-cookie')!.match(/__Host-managed_oauth=([^;]+)/)![1]
  expect(await openPendingOAuth(runtime, browser)).toMatchObject({ kind: 'gmail', purpose: 'sheets', uat_sheet: 1 })
  expect(
    (await request('/api/uat-sheet/connect', 'POST', {}, { ...runtime, OPERATOR_USER_HASHES: undefined })).status,
  ).toBe(403)
  expect((await request('/api/uat-sheet/connect', 'POST', {}, runtime, true)).status).toBe(403)
  expect((await request('/api/uat-sheet/connect', 'POST', {}, runtime, false, false)).status).toBe(403)
  expect((await request('/api/uat-sheet/connect', 'POST', {}, { ...runtime, BETA_ENABLED: 'false' })).status).toBe(409)
  expect(calls).toHaveLength(0)
})
it('creates a private UAT workbook with a Japanese timezone; old inquiries, FAQ grants and budgets stay unchanged', async () => {
  await seedInbox('draft_only', ids.item, 'old', Date.now() - 10000)
  const budgets = (await env.DB.prepare('SELECT * FROM usage ORDER BY metric').all()).results
  await connect()
  expect(creates).toBe(1)
  const create = (await calls.find(r => new URL(r.url).pathname === '/v4/spreadsheets')!.json()) as {
    properties: { timeZone: string }
    sheets: { properties: { title: string } }[]
  }
  expect(create.properties.timeZone).toBe('Asia/Tokyo')
  expect(create.sheets[0].properties.title).toBe('UAT')
  expect(grid).toHaveLength(1)
  const status = await uatSheetStatus(runtime, auth)
  expect(status).toMatchObject({
    active: true,
    url: 'https://docs.google.com/spreadsheets/d/' + spreadsheetId + '/edit',
  })
  expect(status.endsAt! - status.startedAt!).toBe(30 * 86400000)
  const row = await env.DB.prepare('SELECT token_cipher FROM uat_sheet_exports').first<{ token_cipher: string }>()
  expect(row!.token_cipher).not.toContain('synthetic-uat-refresh')
  expect(await open(runtime, `uat-sheet:${ids.tenant}:${ids.user}`, row!.token_cipher)).toEqual({
    refresh_token: 'synthetic-uat-refresh',
  })
  expect((await env.DB.prepare('SELECT * FROM usage ORDER BY metric').all()).results).toEqual(budgets)
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM sheets_connections').first()).toEqual({ n: 0 })
  expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox WHERE status='draft_only'").first()).toEqual({ n: 1 })
})
it('exports draft, review and urgency without raw headers; completion updates the same row and preserves the memo', async () => {
  await connect()
  await inquiry()
  await inquiry('review', '99999999-9999-4999-8999-999999999999')
  await syncUatSheet(runtime, ids.tenant)
  expect(grid).toHaveLength(3)
  expect(grid[1].slice(2, 4)).toEqual(['House', '通常'])
  expect(grid[1][6]).toBe('=SUM(1,2) is literal text')
  expect(grid[2][5]).toBe('要確認')
  expect(grid[2][3]).toBe('至急')
  expect(JSON.stringify(grid)).not.toMatch(/PRIVATE RAW|private-relay|rfcMessageId|token/)
  grid[1][13] = '運営者のメモ'
  await env.DB.prepare("UPDATE inbox SET status='closed',reason='human_marked_handled' WHERE id=?").bind(ids.item).run()
  await env.DB.prepare('INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,handled_at) VALUES(?,?,?,?)')
    .bind(ids.tenant, ids.connection, ids.item, Date.now())
    .run()
  await syncUatSheet(runtime, ids.tenant)
  expect(grid).toHaveLength(3)
  expect(grid[1][8]).toBe('対応済み（人が記録）')
  expect(grid[1][9]).toMatch(/^20\d\d-/)
  expect(grid[1][13]).toBe('運営者のメモ')
  await env.DB.prepare("UPDATE inbox SET reason='host_reply_confirmed' WHERE id=?").bind(ids.item).run()
  await syncUatSheet(runtime, ids.tenant)
  expect(grid[1][8]).toBe('対応済み（ホスト返信を自動検知）')
  expect(grid).toHaveLength(3)
  const before = calls.length
  await syncUatSheet(runtime, ids.tenant)
  expect(calls).toHaveLength(before)
})
it('retries an ambiguous update idempotently rather than appending a duplicate row', async () => {
  await connect()
  await inquiry()
  failWrite = true
  await syncUatSheet(runtime, ids.tenant)
  expect(grid).toHaveLength(2)
  expect((await uatSheetStatus(runtime, auth)).lastError).toBe('uat_sheet_write_failed')
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM uat_sheet_items').first()).toEqual({ n: 0 })
  failWrite = false
  await syncUatSheet(runtime, ids.tenant)
  expect(grid).toHaveLength(2)
  expect(grid[1][0]).toBe(ids.item)
  expect((await uatSheetStatus(runtime, auth)).lastError).toBeNull()
})
it('schedules the next sync and a failed update retry five minutes later', async () => {
  await connect()
  const now = Date.now()
  vi.spyOn(Date, 'now').mockReturnValue(now)
  expect(await syncUatSheet(runtime, ids.tenant)).toBe(now + 5 * 60000)
  await inquiry()
  failWrite = true
  expect(await syncUatSheet(runtime, ids.tenant)).toBe(now + 5 * 60000)
  expect((await uatSheetStatus(runtime, auth)).lastError).toBe('uat_sheet_write_failed')
  failWrite = false
  expect(await syncUatSheet(runtime, ids.tenant)).toBe(now + 5 * 60000)
  expect(grid).toHaveLength(2)
  expect(grid[1][0]).toBe(ids.item)
})
it('never automatically creates another workbook after a lost create response', async () => {
  failCreate = true
  await connect()
  const before = calls.length
  expect(await syncUatSheet(runtime, ids.tenant)).toBeNull()
  expect(calls).toHaveLength(before)
  expect(creates).toBe(1)
  expect(await uatSheetStatus(runtime, auth)).toMatchObject({ active: false, lastError: 'uat_sheet_create_unknown' })
})
it('does not export another tenant and clears a removed inquiry from its existing row', async () => {
  await connect()
  await inquiry()
  await syncUatSheet(runtime, ids.tenant)
  const foreignConnection = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  await env.DB.prepare(
    `INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at)
    VALUES(?,?,?,?,?,'active',?)`,
  )
    .bind(
      foreignConnection,
      ids.other,
      'foreign-sub',
      await hash('foreign@example.test'),
      await seal(runtime, `email:${ids.other}:${foreignConnection}`, 'foreign@example.test'),
      Date.now(),
    )
    .run()
  await env.DB.prepare(
    `INSERT INTO inbox(id,tenant_id,connection_id,message_id,thread_id,status,reason,content_cipher,created_at,expires_at)
    SELECT ?,?,?,message_id,thread_id,status,reason,content_cipher,created_at,expires_at FROM inbox WHERE id=?`,
  )
    .bind('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', ids.other, foreignConnection, ids.item)
    .run()
  await syncUatSheet(runtime, ids.tenant)
  expect(grid).toHaveLength(2)
  await env.DB.prepare('DELETE FROM inbox WHERE id=?').bind(ids.item).run()
  await syncUatSheet(runtime, ids.tenant)
  expect(grid[1].slice(4, 8)).toEqual(['', '', '', ''])
  expect(grid[1][8]).toBe('アプリから削除済み')
  const before = calls.length
  await syncUatSheet(runtime, ids.other)
  expect(calls).toHaveLength(before)
})
it('allows explicit token deletion even when UAT is disabled or key rotation is paused', async () => {
  await connect()
  await stopUatSheet({ ...runtime, BETA_ENABLED: 'false', KEY_ROTATION_ENABLED: 'true' }, auth)
  expect(await env.DB.prepare('SELECT enabled,token_cipher FROM uat_sheet_exports').first()).toEqual({
    enabled: 0,
    token_cipher: null,
  })
})
it('stops all writes and deletes the stored token on expiry or explicit UAT end', async () => {
  await connect()
  await inquiry()
  await env.DB.prepare('UPDATE uat_sheet_exports SET ends_at=?')
    .bind(Date.now() - 1)
    .run()
  const before = calls.length
  expect(await syncUatSheet(runtime, ids.tenant)).toBeNull()
  expect(calls).toHaveLength(before)
  expect(await uatSheetStatus(runtime, auth)).toMatchObject({
    active: false,
    connected: false,
    lastError: 'uat_sheet_ended',
  })
  await saveUatSheetGrant(runtime, auth, 'synthetic-new-refresh')
  await stopUatSheet(runtime, auth)
  expect(await syncUatSheet(runtime, ids.tenant)).toBeNull()
  expect(await uatSheetStatus(runtime, auth)).toMatchObject({ active: false, connected: false })
  expect(calls).toHaveLength(before)
})
it('rechecks owner, operator and key rotation before reading or writing Google', async () => {
  await connect()
  await inquiry()
  const before = calls.length
  await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.user)
    .run()
  await syncUatSheet(runtime, ids.tenant)
  await env.DB.prepare("UPDATE memberships SET role='owner' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.user)
    .run()
  await syncUatSheet({ ...runtime, OPERATOR_USER_HASHES: undefined }, ids.tenant)
  await syncUatSheet({ ...runtime, KEY_ROTATION_ENABLED: 'true' }, ids.tenant)
  expect(calls).toHaveLength(before)
})
it('runs automatic refresh through a tenant-bound durable alarm; stop deletes the alarm', async () => {
  const stub = env.MAILBOX.getByName('uat-sheets:' + ids.tenant)
  await runInDurableObject(stub, async (_obj, state) => {
    const box = new MailboxCoordinator(state, runtime)
    expect(await box.configureUatSheet(auth, 'connect', 'synthetic-refresh')).toEqual({ ok: true })
    expect(await state.storage.getAlarm()).toBeGreaterThan(Date.now())
    await inquiry()
    await box.alarm()
    expect(grid).toHaveLength(2)
    expect(await box.configureUatSheet(auth, 'stop')).toEqual({ ok: true })
    expect(await state.storage.getAlarm()).toBeNull()
  })
})

it('keeps UAT active after day seven and erases the grant only after day thirty', async () => {
  await connect()
  const row = await env.DB.prepare('SELECT started_at FROM uat_sheet_exports').first<{ started_at: number }>()
  const clock = vi.spyOn(Date, 'now').mockReturnValue(row!.started_at + 8 * 86400000)
  await syncUatSheet(runtime, ids.tenant)
  expect((await uatSheetStatus(runtime, auth)).active).toBe(true)
  expect(
    (await env.DB.prepare('SELECT token_cipher IS NOT NULL AS retained FROM uat_sheet_exports').first())?.retained,
  ).toBe(1)
  clock.mockReturnValue(row!.started_at + 30 * 86400000 + 1)
  calls = []
  await syncUatSheet(runtime, ids.tenant)
  expect(calls).toHaveLength(0)
  expect((await uatSheetStatus(runtime, auth)).connected).toBe(false)
})
