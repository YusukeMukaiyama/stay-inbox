import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg, req, verifiedNotification, betaEnv } from './fixtures'
import { inbox } from '../src/managed/db'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification } from '../src/managed/notification-structure'
import {
  initialSharedWorkStatements,
  submissionReviewCandidate,
  mutateSharedWork,
  sharedWorkDto,
} from '../src/managed/shared-work'
import { intakeStatus } from '../src/managed/intake-status'
import { responseSummary } from '../src/managed/response-metrics'
import { inboxWork } from '../src/managed/inbox-work'
import type { Auth, Content, ManagedEnv } from '../src/managed/types'
let auth: Auth
const path = '/api/inbox/' + ids.item + '/shared-work'
function parsed(text: string, host = false): Content {
  const p = parseAirbnbEmail(
    { html: verifiedNotification(text).replace('<p>Guest</p>', host ? '<p>Host</p>' : '<p>Guest</p>') },
    { strict: true },
  )
  return {
    body: p.contextText!,
    structure: structureNotification(p.contextText!.split('\n'), p.warnings),
    authenticated: true,
    draft: '',
    draftSource: 'none',
    subject: 'Synthetic status',
    replyTo: 'relay@reply.airbnb.com',
    rfcMessageId: '<synthetic@airbnb.com>',
    references: '',
    internalDate: Date.now(),
  }
}
async function prepare(text = 'I submitted the registration form.') {
  const content = await seedInbox('review', ids.item, 'synthetic', Date.now(), parsed(text))
  await env.DB.prepare("UPDATE inbox SET reason='no_request_detected' WHERE id=?").bind(ids.item).run()
  return { item: await inbox(cfg, ids.tenant, ids.item), content }
}
const count = async (table: string) =>
  (await env.DB.prepare('SELECT COUNT(*) AS n FROM ' + table).first<{ n: number }>())!.n
beforeEach(async () => {
  auth = await seed('draft_only')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})
it.each([
  'I submitted the registration form.',
  '本人確認フォームを送りました。',
  '已提交护照资料。',
  '여권 정보를 보냈습니다.',
])('keeps a document-related status as a review candidate without asserting submission: %s', async text => {
  const { item, content } = await prepare(text)
  expect(submissionReviewCandidate(item, content)).toBe(true)
  const statements = await initialSharedWorkStatements(cfg, item, content)
  await env.DB.batch(statements)
  const work = await sharedWorkDto(cfg, item)
  expect(work).toMatchObject({
    state: 'pending',
    assigneeId: null,
    origin: 'submission_review',
    revision: 1,
    note: '提出物の確認が必要か確認してください。',
  })
  expect(inboxWork({ status: 'review', reason: item.reason, urgent: false, sharedWork: work })).toMatchObject({
    kind: 'check',
    label: '返信不要・確認作業あり',
  })
  expect(await count('audit_events')).toBe(1)
  await env.DB.batch(await initialSharedWorkStatements(cfg, item, content))
  expect(await count('audit_events')).toBe(1)
  expect(fetch).not.toHaveBeenCalled()
})
it.each([
  'Thanks, we will arrive at six.',
  '写真を送信しました',
  '“Please submit your passport” — thank you.',
  'You wrote: send the registration form. Thank you.',
])('leaves social/travel/photo/quoted instructions as records: %s', async text => {
  const { item, content } = await prepare(text)
  expect(submissionReviewCandidate(item, content)).toBe(false)
  expect(await initialSharedWorkStatements(cfg, item, content)).toEqual([])
})
it('does not turn a host or untrusted/ambiguous message into a submission task', async () => {
  const { item, content } = await prepare()
  expect(submissionReviewCandidate(item, { ...content, authenticated: false })).toBe(false)
  expect(submissionReviewCandidate(item, parsed('I submitted the passport.', true))).toBe(false)
  expect(
    submissionReviewCandidate(item, {
      ...content,
      structure: { ...content.structure!, warnings: ['message_boundary_ambiguous'] },
    }),
  ).toBe(false)
  expect(submissionReviewCandidate({ ...item, reason: 'semantic_faq_missing' }, content)).toBe(false)
})
it('does not write a task or creation audit after its inquiry source changes', async () => {
  const { item, content } = await prepare()
  const statements = await initialSharedWorkStatements(cfg, item, content)
  await env.DB.prepare('UPDATE inbox SET content_cipher=NULL WHERE id=?').bind(ids.item).run()
  await env.DB.batch(statements)
  expect(await count('inbox_shared_work')).toBe(0)
  expect(await count('audit_events')).toBe(0)
})
it('allows two current collaborators to claim, hand off, accept and complete with exact revisions', async () => {
  await prepare()
  await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.viewer)
    .run()
  let r = await req(path, 'PUT', { action: 'save', expectedRevision: 0, note: 'Verify the submitted form.' })
  expect(r.status).toBe(200)
  expect(await r.json()).toMatchObject({ work: { state: 'pending', revision: 1, note: 'Verify the submitted form.' } })
  r = await req(path, 'PUT', { action: 'claim', expectedRevision: 1 })
  expect(r.status).toBe(200)
  expect(await r.json()).toMatchObject({ work: { state: 'in_progress', assigneeId: ids.user, revision: 2 } })
  expect((await req(path, 'PUT', { action: 'claim', expectedRevision: 2 }, true)).status).toBe(409)
  expect((await req(path, 'PUT', { action: 'handoff', expectedRevision: 2, assigneeId: ids.viewer })).status).toBe(200)
  expect((await req(path, 'PUT', { action: 'complete', expectedRevision: 3 })).status).toBe(409)
  r = await req(path, 'PUT', { action: 'claim', expectedRevision: 3 }, true)
  expect(r.status).toBe(200)
  expect(await r.json()).toMatchObject({ work: { state: 'in_progress', assigneeId: ids.viewer, revision: 4 } })
  r = await req(path, 'PUT', { action: 'complete', expectedRevision: 4 }, true)
  expect(r.status).toBe(200)
  expect(await r.json()).toMatchObject({ work: { state: 'done', assigneeId: ids.viewer, revision: 5 } })
  expect((await inbox(cfg, ids.tenant, ids.item)).status).toBe('review')
  const stored = await env.DB.prepare('SELECT note_cipher FROM inbox_shared_work').first<{ note_cipher: string }>()
  expect(stored!.note_cipher).not.toContain('submitted form')
  const audits = await env.DB.prepare('SELECT decision_json FROM audit_events').all<{ decision_json: string }>()
  expect(JSON.stringify(audits.results)).not.toContain('submitted form')
  expect(fetch).not.toHaveBeenCalled()
})
it('rejects viewers, foreign inboxes, stale revisions, CSRF and ineligible assignees', async () => {
  await prepare()
  expect((await req(path, 'PUT', { action: 'save', expectedRevision: 0 }, true)).status).toBe(403)
  expect((await req(path, 'PUT', { action: 'save', expectedRevision: 0 }, false, false)).status).toBe(403)
  expect(
    (await req('/api/inbox/' + ids.foreignProperty + '/shared-work', 'PUT', { action: 'save', expectedRevision: 0 }))
      .status,
  ).toBe(404)
  expect((await req(path, 'PUT', { action: 'handoff', expectedRevision: 0, assigneeId: ids.viewer })).status).toBe(409)
  expect((await req(path, 'PUT', { action: 'save', expectedRevision: 0 })).status).toBe(200)
  expect((await req(path, 'PUT', { action: 'claim', expectedRevision: 0 })).status).toBe(409)
  expect(await count('inbox_shared_work')).toBe(1)
  expect(await count('audit_events')).toBe(1)
})
it('lets only one concurrent claim win without a losing audit', async () => {
  await prepare()
  const result = await Promise.all([
    req(path, 'PUT', { action: 'claim', expectedRevision: 0 }),
    req(path, 'PUT', { action: 'claim', expectedRevision: 0 }),
  ])
  expect(result.map(x => x.status).sort()).toEqual([200, 409])
  expect(await count('audit_events')).toBe(1)
})
it('keeps assignment lost through removal visible and permits an explicit release', async () => {
  await prepare()
  await req(path, 'PUT', { action: 'claim', expectedRevision: 0 })
  await env.DB.prepare("UPDATE memberships SET role='viewer' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.user)
    .run()
  const item = await inbox(cfg, ids.tenant, ids.item)
  expect(await sharedWorkDto(cfg, item)).toMatchObject({
    state: 'in_progress',
    assigneeLabel: '担当者の所属を確認してください',
  })
  await expect(mutateSharedWork(cfg, auth, ids.item, { action: 'release', expectedRevision: 1 })).rejects.toMatchObject(
    { status: 409 },
  )
})
it('counts a reply-free task in list, status and metrics, then returns it to records after task completion', async () => {
  const { item, content } = await prepare()
  await env.DB.batch(await initialSharedWorkStatements(cfg, item, content))
  const local = await betaEnv()
  expect((await intakeStatus(local, auth)).inbox).toMatchObject({
    open: 1,
    nonQuestion: 0,
    replyUndetected: 0,
    actionOnly: 1,
    replyAwaitingConfirmation: 0,
  })
  expect((await responseSummary(local, ids.tenant, 7)).counts).toMatchObject({
    open: 1,
    nonQuestion: 0,
    replyUndetected: 0,
    actionOnly: 1,
  })
  const list = await req('/api/inbox')
  expect(list.status).toBe(200)
  expect(await list.json()).toMatchObject([
    { id: ids.item, sharedWork: { state: 'pending' }, work: { label: '返信不要・確認作業あり' } },
  ])
  expect((await req('/api/inbox?filter=records')).status).toBe(200)
  expect(await (await req('/api/inbox?filter=records')).json()).toEqual([])
  await req(path, 'PUT', { action: 'complete', expectedRevision: 1 })
  expect((await intakeStatus(local, auth)).inbox).toMatchObject({ open: 0, nonQuestion: 1 })
  expect(await (await req('/api/inbox')).json()).toEqual([])
  expect(await (await req('/api/inbox?filter=records')).json()).toMatchObject([{ id: ids.item }])
})
it('rolls task and audit back together if audit persistence fails', async () => {
  await prepare()
  await env.DB.exec(
    "CREATE TRIGGER reject_shared_work_audit BEFORE INSERT ON audit_events WHEN NEW.event='shared_work_updated' BEGIN SELECT RAISE(ABORT,'synthetic_audit_failure'); END",
  )
  const result = await req(path, 'PUT', { action: 'save', expectedRevision: 0, note: 'Review without sending.' })
  expect(result.status).toBe(503)
  expect(await count('inbox_shared_work')).toBe(0)
  expect(await count('audit_events')).toBe(0)
})
it('never changes any row through GET, masks teammate emails for reviewers, and follows inquiry deletion', async () => {
  await prepare()
  const before = await count('audit_events')
  expect(await (await req(path)).json()).toMatchObject({
    work: null,
    members: [{ userId: ids.user, label: 'owner@example.test' }],
  })
  expect(await count('inbox_shared_work')).toBe(0)
  expect(await count('audit_events')).toBe(before)
  await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
    .bind(ids.tenant, ids.viewer)
    .run()
  const r = await req(path, 'GET', undefined, true)
  expect(JSON.stringify(await r.json())).not.toContain('owner@example.test')
  await req(path, 'PUT', { action: 'save', expectedRevision: 0 })
  await env.DB.prepare('DELETE FROM inbox WHERE id=?').bind(ids.item).run()
  expect(await count('inbox_shared_work')).toBe(0)
})
it('rejects closed and expired inquiries', async () => {
  await prepare()
  await env.DB.prepare("UPDATE inbox SET status='closed' WHERE id=?").bind(ids.item).run()
  expect((await req(path, 'PUT', { action: 'save', expectedRevision: 0 })).status).toBe(409)
  await env.DB.prepare("UPDATE inbox SET status='review',expires_at=? WHERE id=?")
    .bind(Date.now() - 1, ids.item)
    .run()
  expect((await req(path, 'PUT', { action: 'save', expectedRevision: 0 })).status).toBe(409)
  expect((await req(path)).status).toBe(404)
})

function beforeBatch(action: () => Promise<void>): ManagedEnv {
  let intercepted = false
  return new Proxy(cfg, {
    get(target, key) {
      if (key === 'DB')
        return new Proxy(env.DB, {
          get(database, method) {
            if (method === 'withSession')
              return (...args: Parameters<D1Database['withSession']>) => {
                const session = database.withSession(...args)
                return new Proxy(session, {
                  get(s, field) {
                    if (field === 'batch')
                      return async (statements: Parameters<typeof s.batch>[0]) => {
                        if (!intercepted) {
                          intercepted = true
                          await action()
                        }
                        return s.batch(statements)
                      }
                    const value = Reflect.get(s, field, s)
                    return typeof value === 'function' ? value.bind(s) : value
                  },
                })
              }
            const value = Reflect.get(database, method, database)
            return typeof value === 'function' ? value.bind(database) : value
          },
        })
      return Reflect.get(target, key, target)
    },
  })
}
it.each(['actor', 'assignee', 'inbox'] as const)(
  'rechecks a concurrently revoked %s at the winning write',
  async changed => {
    await prepare()
    await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
      .bind(ids.tenant, ids.viewer)
      .run()
    const local = beforeBatch(async () => {
      if (changed === 'inbox') await env.DB.prepare("UPDATE inbox SET status='closed' WHERE id=?").bind(ids.item).run()
      else
        await env.DB.prepare('DELETE FROM memberships WHERE tenant_id=? AND user_id=?')
          .bind(ids.tenant, changed === 'actor' ? ids.user : ids.viewer)
          .run()
    })
    await expect(
      mutateSharedWork(
        local,
        auth,
        ids.item,
        changed === 'assignee'
          ? { action: 'handoff', expectedRevision: 0, assigneeId: ids.viewer }
          : { action: 'save', expectedRevision: 0 },
      ),
    ).rejects.toMatchObject({ status: 409 })
    expect(await count('inbox_shared_work')).toBe(0)
    expect(await count('audit_events')).toBe(0)
  },
)
it('rolls an automatic initial review task back if its creation audit fails', async () => {
  const { item, content } = await prepare()
  await env.DB.exec(
    "CREATE TRIGGER reject_initial_work_audit BEFORE INSERT ON audit_events WHEN NEW.event='shared_work_created' BEGIN SELECT RAISE(ABORT,'synthetic_audit_failure'); END",
  )
  await expect(env.DB.batch(await initialSharedWorkStatements(cfg, item, content))).rejects.toThrow()
  expect(await count('inbox_shared_work')).toBe(0)
})
