import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { cfg, ids, seed, seedInbox } from './fixtures'
import { inboxAad, open, seal } from '../src/managed/crypto'
import type { Content, Inbox, ManagedEnv } from '../src/managed/types'
import { saveInboxEvaluation, EvaluationInput } from '../src/managed/inbox-evaluation'
import type { Auth } from '../src/managed/types'

const local: ManagedEnv = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
const prepared = 'Wi-Fi: Guest / private-password'
let auth: Auth
const path = '/api/inbox/' + ids.item + '/evaluation'
const call = (url = path, body?: unknown, viewer = false, csrf = true) =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + url, {
      method: body === undefined ? 'GET' : 'PUT',
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: cfg.APP_ORIGIN,
        'content-type': 'application/json',
        ...(csrf ? { 'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner' } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
  )
const view = async () =>
  (await (await call()).json()) as {
    sourceKey: string
    revision: number
    preparedDraft: string | null
    faqs: { faqId: string }[]
    saved: null | { stale: boolean; label: string }
  }
const input = async (extra: Record<string, unknown> = {}) => {
  const v = await view()
  return {
    sourceKey: v.sourceKey,
    expectedRevision: v.revision,
    label: 'faq_answerable',
    expectedFaqId: 'wifi',
    draftQuality: 'correct',
    ...extra,
  }
}
const count = async () => await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_evaluations').first()
beforeEach(async () => {
  auth = await seed('draft_only')
  await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: prepared })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

describe('owner supplied ground truth', () => {
  it('shows the original automatic draft separately, saves a label, and leaves the inquiry and every provider untouched', async () => {
    const before = await env.DB.prepare('SELECT * FROM inbox').first()
    expect(await view()).toMatchObject({
      preparedDraft: prepared,
      judgmentVersionsMatch: true,
      revision: 0,
      saved: null,
      faqs: [{ faqId: 'wifi' }],
    })
    expect((await call(path, await input())).status).toBe(200)
    expect(await view()).toMatchObject({ revision: 1, saved: { stale: false, label: 'faq_answerable' } })
    expect(await env.DB.prepare('SELECT * FROM inbox').first()).toEqual(before)
    const rows = await env.DB.prepare('SELECT * FROM inbox_evaluations').all()
    expect(rows.results).toHaveLength(1)
    expect(JSON.stringify(rows)).not.toMatch(/private-password|Guest question|Wi-Fi/)
    const audit = await env.DB.prepare(
      "SELECT actor_id,result,decision_json FROM audit_events WHERE event='inbox_evaluated'",
    ).first()
    expect(audit).toMatchObject({ actor_id: ids.user, result: 'human_label' })
    expect(JSON.stringify(audit)).not.toContain('private-password')
    expect(fetch).not.toHaveBeenCalled()
  })
  it('stores optional initial-draft use separately from quality and handling, preserving old clients and allowing explicit clearing', async () => {
    const before = await env.DB.prepare('SELECT * FROM inbox').first()
    const usage = { use: 'edited', reason: 'insufficient', airbnbReply: 'replied' }
    expect(
      (
        await call(
          path,
          await input({
            label: 'unknown',
            expectedFaqId: null,
            draftQuality: 'unknown',
            replyUsage: usage,
            reviewSeconds: 35,
          }),
        )
      ).status,
    ).toBe(200)
    expect(await view()).toMatchObject({
      saved: { draftQuality: 'unknown', reviewSeconds: 35, replyUsage: { ...usage, measurement: 'self_report' } },
    })
    // An older client saves only quality; the current source's optional records survive.
    expect((await call(path, await input())).status).toBe(200)
    expect(await view()).toMatchObject({
      saved: { reviewSeconds: 35, replyUsage: { ...usage, measurement: 'self_report' } },
    })
    expect(
      (
        await call(
          path,
          await input({
            replyUsage: { use: 'unrecorded', reason: 'unrecorded', airbnbReply: 'unrecorded' },
            reviewSeconds: null,
          }),
        )
      ).status,
    ).toBe(200)
    expect(await view()).toMatchObject({
      saved: { reviewSeconds: null, replyUsage: { use: 'unrecorded', airbnbReply: 'unrecorded' } },
    })
    expect(await env.DB.prepare('SELECT * FROM inbox').first()).toEqual(before)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_metrics').first()).toEqual({ n: 0 })
    const audit = await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='inbox_evaluated'").all()
    expect(JSON.stringify(audit)).not.toMatch(/private-password|Wi-Fi|Guest question/)
    expect(fetch).not.toHaveBeenCalled()
  })
  it('flags corrupt saved usage instead of presenting it as a valid unrecorded or unused state', async () => {
    expect(
      (await call(path, await input({ replyUsage: { use: 'edited', reason: 'unrecorded', airbnbReply: 'replied' } })))
        .status,
    ).toBe(200)
    await env.DB.prepare(
      "UPDATE audit_events SET decision_json=json_set(decision_json,'$.replyUsage.use','invalid') WHERE event='inbox_evaluated'",
    ).run()
    expect(await view()).toMatchObject({ saved: { replyUsage: null, replyUsageInvalid: true } })
    const summary = await (await call('/api/evaluation-summary')).json()
    expect(summary).toMatchObject({ usage: { sample: 0, invalid: 1 }, faqDrafts: { eligible: 1, correct: 1 } })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('does not transfer use or effort to a new source, and rejects invented use for absent drafts', async () => {
    expect(
      (
        await call(
          path,
          await input({
            replyUsage: { use: 'unchanged', reason: 'unrecorded', airbnbReply: 'not_replied' },
            reviewSeconds: 1,
          }),
        )
      ).status,
    ).toBe(200)
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    content.preparedDraft = ''
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(local, inboxAad(item), content), ids.item)
      .run()
    expect(
      (
        await call(
          path,
          await input({
            draftQuality: 'no_draft',
            replyUsage: { use: 'unchanged', reason: 'unrecorded', airbnbReply: 'replied' },
          }),
        )
      ).status,
    ).toBe(400)
    expect((await call(path, await input({ draftQuality: 'no_draft' }))).status).toBe(200)
    expect(await view()).toMatchObject({ saved: { reviewSeconds: null, replyUsage: null } })
    expect(
      (
        await call(
          path,
          await input({
            draftQuality: 'no_draft',
            replyUsage: { use: 'not_used', reason: 'no_draft', airbnbReply: 'replied' },
            reviewSeconds: 10800,
          }),
        )
      ).status,
    ).toBe(200)
    expect(await view()).toMatchObject({
      saved: { replyUsage: { use: 'not_used', airbnbReply: 'replied' }, reviewSeconds: 10800 },
    })
    for (const reviewSeconds of [0, 1.5, 10801])
      expect((await call(path, await input({ draftQuality: 'no_draft', reviewSeconds }))).status).toBe(400)
  })
  it('records use of a provisional draft without promoting it to a complete answer', async () => {
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    content.preparedDraftSource = 'provisional'
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(local, inboxAad(item), content), ids.item)
      .run()
    const replyUsage = { use: 'unchanged', reason: 'unrecorded', airbnbReply: 'replied' }
    expect(
      (
        await call(
          path,
          await input({ label: 'human_required', expectedFaqId: null, draftQuality: 'unknown', replyUsage }),
        )
      ).status,
    ).toBe(200)
    expect(await view()).toMatchObject({ saved: { label: 'human_required', draftQuality: 'unknown', replyUsage } })
    expect((await call(path, await input({ replyUsage }))).status).toBe(400)
    expect(fetch).not.toHaveBeenCalled()
  })
  it('accepts uncertainty and unsafe/non-question labels without applying an FAQ or marking handled', async () => {
    for (const label of ['faq_missing', 'human_required', 'not_question', 'unknown']) {
      expect((await call(path, await input({ label, expectedFaqId: null, draftQuality: 'unknown' }))).status).toBe(200)
    }
    expect(await env.DB.prepare('SELECT status FROM inbox').first()).toEqual({ status: 'draft_only' })
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_metrics').first()).toEqual({ n: 0 })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('rejects conflicting labels, arbitrary text and nonexistent FAQ IDs', async () => {
    for (const extra of [
      { label: 'human_required', draftQuality: 'correct', expectedFaqId: null },
      { label: 'faq_missing' },
      { expectedFaqId: null },
      { expectedFaqId: 'not_registered' },
      { draftQuality: 'no_draft' },
      { comment: 'guest@example.test' },
      { to: 'guest@example.test' },
    ])
      expect((await call(path, await input(extra))).status).toBe(400)
    expect(await count()).toEqual({ n: 0 })
  })
  it('enforces owner role, CSRF and tenant isolation for an existing foreign inquiry', async () => {
    const good = await input()
    expect((await call(path, good, true)).status).toBe(403)
    expect((await call(path, good, false, false)).status).toBe(403)
    await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
      .bind(ids.tenant, ids.user)
      .run()
    expect((await call()).status).toBe(403)
    await env.DB.prepare("UPDATE memberships SET role='owner' WHERE tenant_id=? AND user_id=?")
      .bind(ids.tenant, ids.user)
      .run()
    await env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')")
      .bind(ids.other, ids.user)
      .run()
    await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.user).run()
    expect((await call()).status).toBe(404)
    expect((await call(path, good)).status).toBe(404)
    expect(await count()).toEqual({ n: 0 })
  })
  it('rejects an old screen after either FAQ versions or human labels change, without a false audit', async () => {
    const old = await input()
    expect((await call(path, old)).status).toBe(200)
    expect((await call(path, old)).status).toBe(409)
    const next = await input()
    await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
    expect((await call(path, next)).status).toBe(409)
    expect(await view()).toMatchObject({ judgmentVersionsMatch: false, saved: { stale: true } })
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='inbox_evaluated'").first(),
    ).toEqual({ n: 1 })
  })
  it('grades the original draft even after a human edits the visible reply', async () => {
    expect((await call(path, await input())).status).toBe(200)
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    content.draft = 'Manually rewritten reply'
    content.draftSource = 'human'
    await env.DB.prepare("UPDATE inbox SET content_cipher=?,reason='human_draft_saved' WHERE id=?")
      .bind(await seal(local, inboxAad(item), content), ids.item)
      .run()
    expect(await view()).toMatchObject({ preparedDraft: prepared, saved: { stale: false } })
  })
  it('distinguishes no prepared draft from old unmeasured content', async () => {
    const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
    const content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
    content.preparedDraft = ''
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(local, inboxAad(item), content), ids.item)
      .run()
    expect((await call(path, await input({ draftQuality: 'correct' }))).status).toBe(400)
    expect((await call(path, await input({ draftQuality: 'no_draft' }))).status).toBe(200)
    delete content.preparedDraft
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(local, inboxAad(item), content), ids.item)
      .run()
    expect(await view()).toMatchObject({ preparedDraft: null, saved: { stale: true } })
    expect((await call(path, await input({ draftQuality: 'unknown' }))).status).toBe(200)
  })
  it('rolls back the label when the audit fails and deletes labels with their retained inquiry', async () => {
    await env.DB.exec(
      "CREATE TRIGGER deny_evaluation_audit BEFORE INSERT ON audit_events WHEN NEW.event='inbox_evaluated' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
    )
    expect((await call(path, await input())).status).toBe(503)
    expect(await count()).toEqual({ n: 0 })
    await env.DB.exec('DROP TRIGGER deny_evaluation_audit;')
    expect((await call(path, await input())).status).toBe(200)
    await env.DB.prepare('DELETE FROM inbox WHERE id=?').bind(ids.item).run()
    expect(await count()).toEqual({ n: 0 })
  })
  it('cannot evaluate expired content', async () => {
    const good = await input()
    await env.DB.prepare('UPDATE inbox SET expires_at=1 WHERE id=?').bind(ids.item).run()
    expect((await call()).status).toBe(404)
    expect((await call(path, good)).status).toBe(404)
  })
  it.each(['unbound', 'unconfirmed', 'missing_value'])(
    'does not offer a fabricated FAQ answer for %s facts',
    async state => {
      if (state === 'unbound') await env.DB.prepare('UPDATE inbox SET property_id=NULL WHERE id=?').bind(ids.item).run()
      if (state === 'unconfirmed')
        await env.DB.prepare('UPDATE properties SET facts_confirmed=0 WHERE id=?').bind(ids.property).run()
      if (state === 'missing_value')
        await env.DB.prepare("UPDATE faq_versions SET template='Password: {{missing_value}}' WHERE property_id=?")
          .bind(ids.property)
          .run()
      expect((await view()).faqs).toEqual([])
      expect((await call(path, await input())).status).toBe(400)
      expect(
        (await call(path, await input({ label: 'unknown', expectedFaqId: null, draftQuality: 'unknown' }))).status,
      ).toBe(200)
      expect(fetch).not.toHaveBeenCalled()
    },
  )
  it.each(['inquiry', 'property', 'membership', 'session', 'label'] as const)(
    'atomically rejects a concurrent %s change without committing an audit',
    async change => {
      const item = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
      const good = EvaluationInput.parse(await input())
      // Change the database after the snapshot has been read, immediately before its write batch.
      const database = new Proxy(local.DB, {
        get(target, key) {
          if (key !== 'withSession') {
            const value = Reflect.get(target, key, target)
            return typeof value === 'function' ? value.bind(target) : value
          }
          return (...args: Parameters<D1Database['withSession']>) => {
            const session = target.withSession(...args)
            return new Proxy(session, {
              get(s, k) {
                if (k !== 'batch') {
                  const value = Reflect.get(s, k, s)
                  return typeof value === 'function' ? value.bind(s) : value
                }
                return async (statements: D1PreparedStatement[]) => {
                  if (change === 'inquiry')
                    await env.DB.prepare('UPDATE inbox SET content_cipher=NULL WHERE id=?').bind(ids.item).run()
                  if (change === 'property')
                    await env.DB.prepare('UPDATE properties SET config_revision=2 WHERE id=?').bind(ids.property).run()
                  if (change === 'membership')
                    await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
                      .bind(ids.tenant, ids.user)
                      .run()
                  if (change === 'session')
                    await env.DB.prepare('DELETE FROM sessions WHERE token_hash=?').bind(auth.sessionHash).run()
                  if (change === 'label') await call(path, good)
                  return s.batch(statements)
                }
              },
            })
          }
        },
      })
      await expect(saveInboxEvaluation({ ...local, DB: database }, auth, item, good)).rejects.toMatchObject({
        code: 'evaluation_stale',
        status: 409,
      })
      expect(await count()).toEqual({ n: change === 'label' ? 1 : 0 })
      expect(
        await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='inbox_evaluated'").first(),
      ).toEqual({ n: change === 'label' ? 1 : 0 })
    },
  )
  it('lets only one of two simultaneous labels win', async () => {
    const good = await input()
    const statuses = (await Promise.all([call(path, good), call(path, { ...good, draftQuality: 'incorrect' })]))
      .map(r => r.status)
      .sort()
    expect(statuses).toEqual([200, 409])
    expect(
      await env.DB.prepare("SELECT COUNT(*) AS n FROM audit_events WHERE event='inbox_evaluated'").first(),
    ).toEqual({ n: 1 })
  })
})
