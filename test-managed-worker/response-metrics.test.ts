import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { MailboxCoordinator } from '../src/managed/mailbox'
import {
  cfg,
  ids,
  seed,
  seedInbox,
  mockProviders,
  betaEnv,
  lineProviders,
  seedRoutedLine,
  dispatchRoutedLine,
} from './fixtures'
import { open, seal, inboxAad } from '../src/managed/crypto'
import type { Auth, Content, Inbox, ManagedEnv } from '../src/managed/types'

// Draft-only settings: guest mail is never sent and Gmail drafts are never created.
const local: ManagedEnv = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
let auth: Auth
beforeEach(async () => {
  auth = await seed('draft_only')
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
const metrics = (id = ids.item) =>
  env.DB.prepare(
    'SELECT notified_at,first_opened_at,draft_saved_at,handled_at,draft_edit_permille FROM inbox_metrics WHERE inbox_id=?',
  )
    .bind(id)
    .first()
const call = (path: string, options: { method?: string; body?: unknown; viewer?: boolean; config?: ManagedEnv } = {}) =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + path, {
      method: options.method ?? 'GET',
      headers: {
        cookie:
          '__Host-managed_session=' +
          (options.viewer
            ? 'session-viewer-0000000000000000000000000000'
            : 'session-owner-00000000000000000000000000000'),
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': options.viewer ? 'csrf-viewer' : 'csrf-owner',
        'content-type': 'application/json',
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    }),
    options.config ?? local,
  )
const save = (body: string, id = ids.item) => call('/api/inbox/' + id + '/draft', { method: 'PUT', body: { body } })
const stored = async (id = ids.item) => {
  const item = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(id).first<Inbox>())!
  return open(local, inboxAad(item), item.content_cipher!) as Promise<Content>
}
const prepared = 'Wi-Fi: Guest / private-password'

describe('notification and first view', () => {
  it('records when LINE accepted the first notification, once, and keeps the prepared draft inside the encrypted item', async () => {
    const live = await betaEnv(),
      p = lineProviders(),
      started = Date.now()
    await seedRoutedLine(live)
    const sync = async () => {
      const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, live).sync(ids.connection),
      )
      await dispatchRoutedLine(live)
      return result
    }
    expect(await sync()).toEqual({ ok: true })
    expect(p.line).toHaveLength(1)
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
    expect(await open(live, inboxAad(item), item.content_cipher!)).toMatchObject({
      draft: prepared,
      preparedDraft: prepared,
      draftSource: 'template',
    })
    const first = (await metrics(item.id))!
    expect(first).toMatchObject({
      first_opened_at: null,
      draft_saved_at: null,
      handled_at: null,
      draft_edit_permille: null,
    })
    expect(first.notified_at).toBeGreaterThanOrEqual(started)
    expect(first.notified_at).toBeLessThanOrEqual(Date.now())
    expect(await sync()).toEqual({ ok: true })
    expect(await metrics(item.id)).toEqual(first)
    expect(JSON.stringify(await env.DB.prepare('SELECT * FROM inbox_metrics').all())).not.toMatch(
      /private-password|Wi-Fi/,
    )
  })
  it('records no notification time when LINE did not accept the request', async () => {
    const live = await betaEnv(),
      p = lineProviders({ lineStatus: 400 })
    await seedRoutedLine(live)
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, live).sync(ids.connection),
      ),
    ).toEqual({ ok: true })
    await dispatchRoutedLine(live)
    expect(p.line).toHaveLength(1)
    expect(await env.DB.prepare("SELECT state FROM notification_batches WHERE channel='line'").first()).toEqual({
      state: 'failed',
    })
    const item = (await env.DB.prepare('SELECT id FROM inbox').first<{ id: string }>())!
    expect((await metrics(item.id))?.notified_at ?? null).toBeNull()
  })
  it('records the first view of an inquiry by an owner or reviewer, but not by a viewer or the list', async () => {
    await seedInbox()
    await seedInbox('draft_only', '99999999-9999-4999-8999-999999999999', 'second-message')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Error('external_disabled')
      }),
    )
    expect((await call('/api/inbox/' + ids.item, { viewer: true })).status).toBe(200)
    expect((await metrics())?.first_opened_at ?? null).toBeNull()
    const before = Date.now()
    expect((await call('/api/inbox/' + ids.item)).status).toBe(200)
    const opened = (await metrics())!.first_opened_at as number
    expect(opened).toBeGreaterThanOrEqual(before)
    await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE user_id=?").bind(ids.user).run()
    expect((await call('/api/inbox')).status).toBe(200)
    expect((await metrics())!.first_opened_at).toBe(opened)
    // Loading the list is not reading an inquiry.
    expect((await metrics('99999999-9999-4999-8999-999999999999'))?.first_opened_at ?? null).toBeNull()
    expect((await call('/api/inbox/99999999-9999-4999-8999-999999999999')).status).toBe(200)
    expect((await metrics('99999999-9999-4999-8999-999999999999'))!.first_opened_at).toBeGreaterThanOrEqual(opened)
    expect(fetch).not.toHaveBeenCalled()
  })
})

describe('saved replies', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Error('external_disabled')
      }),
    )
  })
  it('records an unchanged prepared draft as a zero edit together with the first save, while leaving the inquiry unanswered', async () => {
    await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
    const before = Date.now()
    expect((await save(prepared)).status).toBe(200)
    const row = (await metrics())!
    expect(row).toMatchObject({ draft_edit_permille: 0, notified_at: null })
    expect(row.draft_saved_at).toBeGreaterThanOrEqual(before)
    expect(row.handled_at).toBeNull()
    expect(JSON.stringify(await env.DB.prepare('SELECT * FROM inbox_metrics').all())).not.toContain('private-password')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('keeps the first save while later saves update edits without completing the inquiry', async () => {
    await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
    expect((await save(prepared + ' Enjoy your stay!')).status).toBe(200)
    const first = (await metrics())!
    expect(first.draft_edit_permille).toBeGreaterThan(0)
    expect(first.draft_edit_permille).toBeLessThanOrEqual(1000)
    await new Promise(resolve => setTimeout(resolve, 5))
    expect((await save('A completely different answer written by the host.')).status).toBe(200)
    const second = (await metrics())!
    expect(second).toMatchObject({ draft_saved_at: first.draft_saved_at, handled_at: first.handled_at })
    expect(second.draft_edit_permille).toBeGreaterThan(first.draft_edit_permille as number)
    expect(await stored()).toMatchObject({ preparedDraft: prepared, draftSource: 'human' })
  })
  it('does not count clearing the draft as a response', async () => {
    await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
    expect((await save('')).status).toBe(200)
    expect((await metrics())?.handled_at ?? null).toBeNull()
  })
  it.each([
    { name: 'nothing was prepared', extra: { preparedDraft: '', draft: '' } },
    { name: 'the item predates prepared drafts', extra: {} },
  ])('stores no edit ratio when $name', async ({ extra }) => {
    await seedInbox('review', ids.item, 'gmail-message', Date.now(), extra)
    expect((await save('Hand-written answer')).status).toBe(200)
    const row = (await metrics())!
    expect(row.draft_edit_permille).toBeNull()
    expect(row.handled_at).toBeNull()
  })
  it('compares a selected approved FAQ with the prepared draft', async () => {
    await seedInbox('review', ids.item, 'gmail-message', Date.now(), { preparedDraft: '', draft: '' })
    expect(
      (
        await call('/api/inbox/' + ids.item + '/templates', {
          method: 'POST',
          body: { faqId: 'wifi', expectedConfigRevision: 1 },
        })
      ).status,
    ).toBe(200)
    expect(await metrics()).toMatchObject({ draft_edit_permille: null })
    expect((await metrics())!.handled_at).toBeNull()
    await env.DB.prepare('DELETE FROM inbox_metrics').run()
    const item = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(ids.item).first<Inbox>())!
    const content = await stored()
    content.preparedDraft = prepared + ' Welcome!'
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(local, inboxAad(item), content), ids.item)
      .run()
    expect(
      (
        await call('/api/inbox/' + ids.item + '/templates', {
          method: 'POST',
          body: { faqId: 'wifi', expectedConfigRevision: 1 },
        })
      ).status,
    ).toBe(200)
    expect((await metrics())!.draft_edit_permille).toBeGreaterThan(0)
  })
  it('stores the re-judged draft as prepared after a person confirms the property', async () => {
    await env.DB.prepare('DELETE FROM thread_bindings').run()
    vi.unstubAllGlobals()
    mockProviders({ historyMessage: true })
    const sync = () =>
      runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, local).sync(ids.connection),
      )
    expect(await sync()).toEqual({ ok: true })
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
    expect(await stored(item.id)).toMatchObject({ draft: '', preparedDraft: '' })
    expect(
      await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
        new MailboxCoordinator(state, local).bindProperty(auth, item.id, ids.property),
      ),
    ).toEqual({ ok: true })
    expect(await stored(item.id)).toMatchObject({ draft: prepared, preparedDraft: prepared })
    expect((await save(prepared, item.id)).status).toBe(200)
    expect((await metrics(item.id))!.draft_edit_permille).toBe(0)
  }, 15000)
  it('rolls back the saved draft when its measurement cannot be written', async () => {
    await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
    const before = await env.DB.prepare('SELECT content_cipher,status,reason FROM inbox WHERE id=?')
      .bind(ids.item)
      .first()
    await env.DB.exec(
      "CREATE TRIGGER deny_metrics BEFORE INSERT ON inbox_metrics BEGIN SELECT RAISE(ABORT,'metrics unavailable'); END;",
    )
    expect((await save('Replacement draft')).status).toBe(503)
    expect(
      await env.DB.prepare('SELECT content_cipher,status,reason FROM inbox WHERE id=?').bind(ids.item).first(),
    ).toEqual(before)
    expect(await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='draft_edited'").first()).toEqual({
      n: 0,
    })
  })
})

describe('marking an inquiry handled', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Error('external_disabled')
      }),
    )
  })
  const handled = (options: { body?: unknown; viewer?: boolean; id?: string } = {}) =>
    call('/api/inbox/' + (options.id ?? ids.item) + '/handled', {
      method: 'POST',
      body: options.body ?? { confirm: true },
      viewer: options.viewer,
    })
  it.each(['owner', 'reviewer'])(
    '%s closes the item as a human decision, records the response time once and never contacts a provider',
    async role => {
      await env.DB.prepare('UPDATE memberships SET role=? WHERE tenant_id=? AND user_id=?')
        .bind(role, ids.tenant, ids.user)
        .run()
      await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
      const before = Date.now()
      expect((await handled()).status).toBe(200)
      expect(await env.DB.prepare('SELECT status,reason FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
        status: 'closed',
        reason: 'human_marked_handled',
      })
      const first = (await metrics())!
      expect(first).toMatchObject({ draft_saved_at: null, draft_edit_permille: null })
      expect(first.handled_at).toBeGreaterThanOrEqual(before)
      expect((await handled()).status).toBe(200)
      expect(await metrics()).toEqual(first)
      const audits = (
        await env.DB.prepare("SELECT actor_id,result,inbox_id FROM audit_events WHERE event='inbox_handled'").all()
      ).results
      expect(audits).toEqual([{ actor_id: ids.user, result: 'closed', inbox_id: ids.item }])
      expect(await (await call('/api/inbox')).json()).toEqual([])
      expect(await (await call('/api/inbox/' + ids.item)).json()).toMatchObject({
        status: 'closed',
        content: { draft: prepared },
      })
      expect(
        await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
          state.storage.list({ prefix: 'send:' }),
        ),
      ).toEqual(new Map())
      expect(fetch).not.toHaveBeenCalled()
    },
  )
  it('records explicit completion after a saved draft and replaces an incorrect legacy completion time', async () => {
    await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
    expect((await save(prepared)).status).toBe(200)
    const saved = (await metrics())!
    await env.DB.prepare('UPDATE inbox_metrics SET handled_at=? WHERE inbox_id=?')
      .bind(Number(saved.draft_saved_at) - 1000, ids.item)
      .run()
    await new Promise(resolve => setTimeout(resolve, 5))
    expect((await handled()).status).toBe(200)
    const closed = (await metrics())!
    expect(closed.draft_saved_at).toBe(saved.draft_saved_at)
    expect(closed.handled_at).toBeGreaterThan(Number(saved.draft_saved_at))
    expect((await handled()).status).toBe(200)
    expect(await metrics()).toEqual(closed)
  })
  it('enforces role, CSRF, organization and a confirmation-only body', async () => {
    await seedInbox()
    expect((await handled({ viewer: true })).status).toBe(403)
    const forged = await worker.fetch(
      new Request(cfg.APP_ORIGIN + '/api/inbox/' + ids.item + '/handled', {
        method: 'POST',
        headers: {
          cookie: '__Host-managed_session=session-owner-00000000000000000000000000000',
          origin: cfg.APP_ORIGIN,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ confirm: true }),
      }),
      local,
    )
    expect(forged.status).toBe(403)
    for (const body of [{}, { confirm: false }, { confirm: true, to: 'guest@example.test' }])
      expect((await handled({ body })).status).toBe(400)
    await env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')")
      .bind(ids.other, ids.user)
      .run()
    await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.user).run()
    expect((await handled()).status).toBe(404)
    expect(await env.DB.prepare('SELECT status FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      status: 'review',
    })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('never closes an item whose sending is in progress or uncertain, or that has expired', async () => {
    await seedInbox()
    for (const status of ['sent', 'sending', 'send_unknown']) {
      await env.DB.prepare('UPDATE inbox SET status=? WHERE id=?').bind(status, ids.item).run()
      expect((await handled()).status).toBe(409)
      expect(await env.DB.prepare('SELECT status FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({ status })
    }
    await env.DB.prepare("UPDATE inbox SET status='review',expires_at=1 WHERE id=?").bind(ids.item).run()
    expect((await handled()).status).toBe(409)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_metrics').first()).toEqual({ n: 0 })
  })
  it('leaves the item open when the decision cannot be audited', async () => {
    await seedInbox()
    await env.DB.exec(
      "CREATE TRIGGER deny_handled_audit BEFORE INSERT ON audit_events WHEN NEW.event='inbox_handled' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
    )
    expect((await handled()).status).toBe(503)
    expect(await env.DB.prepare('SELECT status,reason FROM inbox WHERE id=?').bind(ids.item).first()).toEqual({
      status: 'review',
      reason: 'test',
    })
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_metrics').first()).toEqual({ n: 0 })
  })
})

describe('owner summary', () => {
  beforeEach(() => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw Error('external_disabled')
      }),
    )
  })
  const hour = 3600000,
    minute = 60000
  async function item(
    key: string,
    status: Inbox['status'],
    createdAgo: number,
    m: { notified?: number; opened?: number; saved?: number; handled?: number; permille?: number | null } = {},
  ) {
    const id = `aaaaaaaa-aaaa-4aaa-8aaa-${key.padStart(12, '0')}`,
      now = Date.now()
    await seedInbox(status, id, 'message-' + key, now - createdAgo)
    const at = (ago?: number) => (ago === undefined ? null : now - ago)
    if (Object.keys(m).length)
      await env.DB.prepare(
        'INSERT INTO inbox_metrics(tenant_id,connection_id,inbox_id,notified_at,first_opened_at,draft_saved_at,handled_at,draft_edit_permille) VALUES(?,?,?,?,?,?,?,?)',
      )
        .bind(
          ids.tenant,
          ids.connection,
          id,
          at(m.notified),
          at(m.opened),
          at(m.saved),
          at(m.handled),
          m.permille ?? null,
        )
        .run()
    if (['closed', 'sent'].includes(status))
      await env.DB.prepare(
        'INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,result,created_at) VALUES(?,?,?,?,?,?,?,?)',
      )
        .bind(
          crypto.randomUUID(),
          ids.tenant,
          ids.connection,
          id,
          status === 'closed' ? 'inbox_handled' : 'send_result',
          ids.user,
          status === 'closed' ? 'closed' : 'sent',
          at(m.handled) ?? now,
        )
        .run()
  }
  async function sample() {
    await item('a', 'draft_only', 11 * hour, {
      notified: 10 * hour,
      opened: 9 * hour,
      saved: 8 * hour,
      handled: 8 * hour,
      permille: 0,
    })
    await item('b', 'review', 7 * hour, {
      notified: 6 * hour,
      opened: 5.5 * hour,
      saved: 2 * hour,
      handled: 2 * hour,
      permille: 150,
    })
    await item('c', 'closed', 6 * hour, { notified: 5 * hour, handled: 4 * hour })
    await item('d', 'review', 5 * hour, { notified: 4 * hour })
    await item('e', 'draft_only', 1 * hour)
    await item('f', 'review', 2 * hour, { saved: 1 * hour, handled: 1 * hour, permille: null })
    await item('g', 'draft_only', 4 * hour, {
      notified: 3 * hour,
      saved: 30 * minute,
      handled: 30 * minute,
      permille: 650,
    })
    // Sent through the (currently closed) send path: handled, but no reply was saved in the app.
    await item('i', 'sent', 3 * hour)
    // Outside the 30-day period, and another organization's mailbox: neither may be counted.
    await item('h', 'review', 31 * 24 * hour, { notified: 31 * 24 * hour - hour })
    const other = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    await env.DB.prepare(
      "INSERT INTO connections(id,tenant_id,google_sub,email_hash,email_cipher,status,created_at) VALUES(?,?,?,?,?,'active',?)",
    )
      .bind(other, ids.other, 'other-sub', 'other-hash', 'other-cipher', Date.now())
      .run()
    await env.DB.prepare(
      "INSERT INTO inbox(id,tenant_id,connection_id,message_id,thread_id,status,reason,created_at,expires_at) VALUES(?,?,?,?,?,'review','test',?,?)",
    )
      .bind(
        'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        ids.other,
        other,
        'foreign',
        'foreign-thread',
        Date.now() - 5 * hour,
        Date.now() + hour,
      )
      .run()
  }
  it('shares one work definition across the list, metrics, intake and oldest unresolved without rewriting history', async () => {
    await item('1', 'review', 4 * hour, { notified: 4 * hour, opened: hour })
    const workId = 'aaaaaaaa-aaaa-4aaa-8aaa-000000000001'
    for (const key of ['2', '3', '4', '5']) {
      await item(key, 'review', 10 * hour, { notified: 9 * hour, opened: hour })
      await env.DB.prepare("UPDATE inbox SET reason='no_request_detected' WHERE id=?")
        .bind('aaaaaaaa-aaaa-4aaa-8aaa-' + key.padStart(12, '0'))
        .run()
    }
    const before = await env.DB.prepare('SELECT id,status,reason FROM inbox ORDER BY id').all()
    expect(await (await call('/api/inbox-metrics')).json()).toMatchObject({
      counts: { received: 5, open: 1, overdue: 1, nonQuestion: 4 },
      medians: { notifiedToOpened: { sample: 1 } },
    })
    expect(await (await call('/api/status')).json()).toMatchObject({ inbox: { open: 1, nonQuestion: 4 } })
    expect(await (await call('/api/operations')).json()).toMatchObject({
      inbox: {
        oldestUnresolvedAt: (await env.DB.prepare('SELECT created_at FROM inbox WHERE id=?')
          .bind(workId)
          .first<{ created_at: number }>())!.created_at,
      },
    })
    const list = (await (await call('/api/inbox')).json()) as { id: string }[]
    expect(list.map(x => x.id)).toEqual([workId])
    expect((await env.DB.prepare('SELECT id,status,reason FROM inbox ORDER BY id').all()).results).toEqual(
      before.results,
    )
    // Urgent non-questions remain actionable; a completed record leaves work.
    await env.DB.prepare("UPDATE inbox SET urgent=1 WHERE id LIKE '%000000000002'").run()
    await env.DB.prepare("UPDATE inbox SET status='closed' WHERE id=?").bind(workId).run()
    expect(await (await call('/api/inbox-metrics')).json()).toMatchObject({
      counts: { received: 5, open: 1, handled: 1, nonQuestion: 3 },
    })
    expect(await (await call('/api/status')).json()).toMatchObject({ inbox: { open: 1, urgent: 1, nonQuestion: 3 } })
    await env.DB.prepare("UPDATE inbox SET expires_at=1 WHERE id LIKE '%000000000002'").run()
    expect(await (await call('/api/inbox-metrics')).json()).toMatchObject({
      counts: { received: 4, open: 0, overdue: 0, nonQuestion: 3 },
    })
    expect(await (await call('/api/status')).json()).toMatchObject({ inbox: { open: 0, nonQuestion: 3 } })
    expect(await (await call('/api/operations')).json()).toMatchObject({ inbox: { oldestUnresolvedAt: null } })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('includes the exact period boundary but excludes the preceding millisecond', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.now())
    await item('1', 'review', 24 * hour)
    await item('2', 'review', 24 * hour + 1)
    expect(await (await call('/api/inbox-metrics?days=1')).json()).toMatchObject({ counts: { received: 1, open: 1 } })
    // Intake describes the retained scope, while the one-day metric is received-in-period.
    expect(await (await call('/api/status')).json()).toMatchObject({ inbox: { open: 2 } })
  })
  it('reports counts, median response times, the edit distribution and overdue items for the owner only', async () => {
    await sample()
    const response = await call('/api/inbox-metrics')
    expect(response.status).toBe(200)
    const summary = (await response.json()) as Record<string, unknown>
    expect(summary).toMatchObject({
      days: 30,
      overdueAfterMinutes: 180,
      smallEditMaxPercent: 20,
      counts: { received: 8, notified: 5, opened: 2, handled: 2, open: 6, overdue: 4 },
      medians: {
        notifiedToOpened: { medianMs: 45 * minute, sample: 2 },
        notifiedToHandled: { medianMs: hour, sample: 1 },
      },
      edits: { unchanged: 1, small: 1, large: 1, noPreparedDraft: 1, notSaved: 2 },
    })
    expect(JSON.stringify(summary)).not.toMatch(/Wi-Fi|private-password|Guest question|relay@|gmail-thread/)
    expect((await call('/api/inbox-metrics', { viewer: true })).status).toBe(403)
    await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE user_id=?").bind(ids.user).run()
    expect((await call('/api/inbox-metrics')).status).toBe(403)
    expect(fetch).not.toHaveBeenCalled()
  })
  it('limits the period on request and rejects periods beyond the retained 30 days', async () => {
    await sample()
    expect(await (await call('/api/inbox-metrics?days=1')).json()).toMatchObject({ days: 1, counts: { received: 8 } })
    await env.DB.prepare('UPDATE inbox SET created_at=? WHERE id=?')
      .bind(Date.now() - 3 * 24 * hour, 'aaaaaaaa-aaaa-4aaa-8aaa-00000000000a')
      .run()
    expect(await (await call('/api/inbox-metrics?days=1')).json()).toMatchObject({
      counts: { received: 7, notified: 4 },
    })
    for (const days of ['0', '31', 'x', '1.5']) expect((await call('/api/inbox-metrics?days=' + days)).status).toBe(400)
  })
  it('counts a send confirmed by reconciliation and never counts an unconfirmed send as completion', async () => {
    await item('j', 'sent', 3 * hour, { notified: 2 * hour, handled: hour })
    await env.DB.prepare("UPDATE audit_events SET event='send_reconciled' WHERE inbox_id=?")
      .bind('aaaaaaaa-aaaa-4aaa-8aaa-00000000000j')
      .run()
    await item('k', 'send_unknown', 3 * hour, { notified: 2 * hour, handled: hour })
    expect(await (await call('/api/inbox-metrics')).json()).toMatchObject({
      counts: { handled: 1 },
      medians: { notifiedToHandled: { medianMs: hour, sample: 1 } },
    })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('returns empty medians instead of inventing a number when nothing was measured', async () => {
    expect(await (await call('/api/inbox-metrics')).json()).toMatchObject({
      counts: { received: 0, overdue: 0 },
      medians: { notifiedToOpened: { medianMs: null, sample: 0 }, notifiedToHandled: { medianMs: null, sample: 0 } },
    })
  })
})
