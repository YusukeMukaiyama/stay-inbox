import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { cfg, ids, seed, seedInbox } from './fixtures'
import { inboxAad, seal } from '../src/managed/crypto'
import { EvaluationInput, evaluationSnapshot, saveInboxEvaluation } from '../src/managed/inbox-evaluation'
import { evaluationSummary } from '../src/managed/evaluation-summary'
import type { Auth, Content, Inbox, ManagedEnv } from '../src/managed/types'
import type { EvaluationSummaryDto, InboxEvaluationDto } from '../src/managed/ui-contracts'

const local: ManagedEnv = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
let auth: Auth
const path = (id = ids.item) => '/api/inbox/' + id + '/evaluation'
const call = (url = path(), body?: unknown, viewer = false, csrf = true) =>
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
const view = async (id = ids.item) => (await (await call(path(id))).json()) as InboxEvaluationDto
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
const summary = async () => (await (await call('/api/evaluation-summary')).json()) as EvaluationSummaryDto
const audits = async () =>
  await env.DB.prepare("SELECT * FROM audit_events WHERE event='inbox_evaluated' ORDER BY created_at,id").all()
const noMeasurement = { sample: 0, medianSeconds: null, measurement: 'self_report' }
async function label(
  n: number,
  seconds: number | undefined,
  prepared: string | null = 'Prepared answer',
  versionsMatch = true,
) {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(n).padStart(12, '0')
  const content = await seedInbox(
    'review',
    id,
    'review-effort-' + n,
    Date.now(),
    prepared === null ? {} : { preparedDraft: prepared },
  )
  if (!versionsMatch) await env.DB.prepare('UPDATE inbox SET config_revision=0 WHERE id=?').bind(id).run()
  const row = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(id).first<Inbox>())!,
    dto = (await evaluationSnapshot(local, row)).dto
  await saveInboxEvaluation(
    local,
    auth,
    row,
    EvaluationInput.parse({
      sourceKey: dto.sourceKey,
      expectedRevision: dto.revision,
      label: 'faq_answerable',
      expectedFaqId: 'wifi',
      draftQuality: prepared === null ? 'unknown' : prepared === '' ? 'no_draft' : 'correct',
      ...(seconds === undefined ? {} : { reviewSeconds: seconds }),
    }),
  )
  return { id, content }
}
async function changeContent(id: string, content: Content) {
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
    .bind(await seal(local, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id }), content), id)
    .run()
}
beforeEach(async () => {
  auth = await seed('draft_only')
  await seedInbox('draft_only', ids.item, 'gmail-message', Date.now(), { preparedDraft: 'Original automatic reply' })
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  expect(fetch).not.toHaveBeenCalled()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  await reset()
})

describe('self reported review effort', () => {
  it('saves actual work seconds only with its evaluation and leaves inquiry, metrics, provider credentials and AI usage untouched', async () => {
    const before = await env.DB.batch([
      env.DB.prepare('SELECT * FROM inbox'),
      env.DB.prepare('SELECT * FROM inbox_metrics'),
      env.DB.prepare('SELECT * FROM connections'),
      env.DB.prepare("SELECT * FROM usage WHERE metric NOT LIKE 'api:%'"),
    ])
    const good = await input({ reviewSeconds: 125 })
    expect((await call(path(), good)).status).toBe(200)
    expect(await view()).toMatchObject({ revision: 1, saved: { stale: false, reviewSeconds: 125 } })
    const rows = await audits()
    expect(rows.results).toHaveLength(1)
    expect(JSON.parse(String(rows.results[0].decision_json))).toEqual({
      label: 'faq_answerable',
      expectedFaqId: 'wifi',
      draftQuality: 'correct',
      revision: 1,
      sourceKey: good.sourceKey,
      reviewSeconds: 125,
      measurement: 'self_report',
    })
    expect((await summary()).reviewEffort).toEqual({ sample: 1, medianSeconds: 125, measurement: 'self_report' })
    const after = await env.DB.batch([
      env.DB.prepare('SELECT * FROM inbox'),
      env.DB.prepare('SELECT * FROM inbox_metrics'),
      env.DB.prepare('SELECT * FROM connections'),
      env.DB.prepare("SELECT * FROM usage WHERE metric NOT LIKE 'api:%'"),
    ])
    expect(after.map(r => r.results)).toEqual(before.map(r => r.results))
    expect(JSON.stringify(rows.results)).not.toMatch(/Original automatic reply|Guest question|private-password/)
  })
  it('accepts the one second and three hour bounds and counts the latest revision once', async () => {
    for (const seconds of [1, 10800])
      expect((await call(path(), await input({ reviewSeconds: seconds }))).status).toBe(200)
    expect(await view()).toMatchObject({ revision: 2, saved: { reviewSeconds: 10800 } })
    expect((await summary()).reviewEffort).toEqual({ sample: 1, medianSeconds: 10800, measurement: 'self_report' })
  })
  it.each([0, -1, 1.5, 10801, '60', true])(
    'rejects invalid seconds %s without storing an evaluation or audit',
    async seconds => {
      expect((await call(path(), await input({ reviewSeconds: seconds }))).status).toBe(400)
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_evaluations').first()).toEqual({ n: 0 })
      expect((await audits()).results).toEqual([])
    },
  )
  it('requires owner, CSRF, the current tenant and the current source/revision for a measured save', async () => {
    const good = await input({ reviewSeconds: 75 })
    expect((await call(path(), good, true)).status).toBe(403)
    expect((await call(path(), good, false, false)).status).toBe(403)
    expect((await call(path(), { ...good, sourceKey: 'A'.repeat(43) })).status).toBe(409)
    expect((await call(path(), good)).status).toBe(200)
    expect((await call(path(), good)).status).toBe(409)
    expect(await view()).toMatchObject({ revision: 1, saved: { reviewSeconds: 75 } })
    await env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')")
      .bind(ids.other, ids.user)
      .run()
    await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.user).run()
    expect((await call()).status).toBe(404)
    expect((await call(path(), good)).status).toBe(404)
    expect((await summary()).reviewEffort).toEqual(noMeasurement)
    expect((await audits()).results).toHaveLength(1)
  })
  it('preserves an omitted current-source measurement for older clients and clears only explicit null', async () => {
    expect((await call(path(), await input({ reviewSeconds: 90 }))).status).toBe(200)
    expect((await call(path(), await input({ draftQuality: 'incorrect' }))).status).toBe(200)
    expect(await view()).toMatchObject({ revision: 2, saved: { reviewSeconds: 90, draftQuality: 'incorrect' } })
    expect((await summary()).reviewEffort).toEqual({ sample: 1, medianSeconds: 90, measurement: 'self_report' })
    expect((await call(path(), await input({ reviewSeconds: null }))).status).toBe(200)
    expect((await summary()).reviewEffort).toEqual(noMeasurement)
    expect((await audits()).results).toHaveLength(3)
  })
  it('leaves legacy audits unmeasured while retaining their valid quality label', async () => {
    expect((await call(path(), await input({ reviewSeconds: 90 }))).status).toBe(200)
    await env.DB.prepare("UPDATE audit_events SET decision_json=? WHERE event='inbox_evaluated'")
      .bind(JSON.stringify({ label: 'faq_answerable', expectedFaqId: 'wifi', draftQuality: 'correct', revision: 1 }))
      .run()
    expect(await view()).toMatchObject({ saved: { reviewSeconds: null } })
    expect(await summary()).toMatchObject({ faqDrafts: { eligible: 1, correct: 1 }, reviewEffort: noMeasurement })
  })
  it.each([
    ['malformed JSON', '{'],
    ['non-object', '[]'],
    ['null', 'null'],
    ['zero', JSON.stringify({ reviewSeconds: 0 })],
    ['fractional', JSON.stringify({ reviewSeconds: 1.5 })],
    ['too long', JSON.stringify({ reviewSeconds: 10801 })],
    ['string', JSON.stringify({ reviewSeconds: '60' })],
    ['unknown measurement', JSON.stringify({ measurement: 'elapsed' })],
    ['wrong revision', JSON.stringify({ revision: 2 })],
    ['wrong source', JSON.stringify({ sourceKey: 'A'.repeat(43) })],
  ])('treats %s audit data as unmeasured without failing or writing on read', async (_name, override) => {
    expect((await call(path(), await input({ reviewSeconds: 90 }))).status).toBe(200)
    const rows = await audits(),
      original = JSON.parse(String(rows.results[0].decision_json))
    const decision = ['{', '[]', 'null'].includes(override)
      ? override
      : JSON.stringify({ ...original, ...JSON.parse(override) })
    await env.DB.prepare("UPDATE audit_events SET decision_json=? WHERE event='inbox_evaluated'").bind(decision).run()
    const before = (await audits()).results
    expect(await view()).toMatchObject({ saved: { reviewSeconds: null } })
    expect((await summary()).reviewEffort).toEqual(noMeasurement)
    expect((await audits()).results).toEqual(before)
  })
  it('uses only the matching tenant, mailbox, source and revision audit even if unrelated or duplicate audits are newer', async () => {
    expect((await call(path(), await input({ reviewSeconds: 90 }))).status).toBe(200)
    const row = (await audits()).results[0],
      original = JSON.parse(String(row.decision_json))
    for (const [n, tenant, connection, override] of [
      [1, ids.other, ids.connection, {}],
      [2, ids.tenant, ids.foreignProperty, {}],
      [3, ids.tenant, ids.connection, { sourceKey: 'A'.repeat(43) }],
      [4, ids.tenant, ids.connection, { revision: 2 }],
    ] as const) {
      await env.DB.prepare(
        "INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,decision_json,result,created_at) VALUES(?,?,?,?, 'inbox_evaluated',?,?,'human_label',?)",
      )
        .bind(
          'unrelated-' + n,
          tenant,
          connection,
          ids.item,
          ids.user,
          JSON.stringify({ ...original, reviewSeconds: 1000, ...override }),
          Date.now() + n,
        )
        .run()
    }
    await env.DB.prepare(
      "INSERT INTO audit_events(id,tenant_id,connection_id,inbox_id,event,actor_id,decision_json,result,created_at) VALUES(?,?,?,?, 'inbox_evaluated',?,?,'human_label',?)",
    )
      .bind(
        'duplicate-valid',
        ids.tenant,
        ids.connection,
        ids.item,
        ids.user,
        JSON.stringify(original),
        Date.now() + 10,
      )
      .run()
    expect(await view()).toMatchObject({ saved: { reviewSeconds: 90 } })
    expect((await summary()).reviewEffort).toEqual({ sample: 1, medianSeconds: 90, measurement: 'self_report' })
  })
  it('calculates odd and even medians from measured valid labels and excludes missing times', async () => {
    await label(1, 10)
    await label(2, 21)
    await label(3, 100)
    await label(4, undefined)
    expect((await summary()).reviewEffort).toEqual({ sample: 3, medianSeconds: 21, measurement: 'self_report' })
    await label(5, 40)
    expect((await summary()).reviewEffort).toEqual({ sample: 4, medianSeconds: 30.5, measurement: 'self_report' })
  })
  it('excludes changed, old, unreadable and expired inquiries but keeps effort on an unmeasured original draft', async () => {
    await label(1, 60)
    const changed = await label(2, 500)
    changed.content.body = 'Different question'
    await changeContent(changed.id, changed.content)
    await label(3, 600, 'Prepared answer', false)
    await label(4, 700, null)
    const unreadable = await label(5, 800)
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?').bind('invalid', unreadable.id).run()
    const expired = await label(6, 900)
    await env.DB.prepare('UPDATE inbox SET expires_at=1 WHERE id=?').bind(expired.id).run()
    expect(await view(changed.id)).toMatchObject({ saved: { stale: true, reviewSeconds: null } })
    expect(await summary()).toMatchObject({
      excluded: { stale: 1, versionsChanged: 1, unmeasured: 1, unreadable: 1 },
      reviewEffort: { sample: 2, medianSeconds: 380, measurement: 'self_report' },
    })
    expect((await call(path(expired.id))).status).toBe(404)
  })
  it('keeps measured labels atomic with their audit', async () => {
    await env.DB.exec(
      "CREATE TRIGGER deny_review_effort_audit BEFORE INSERT ON audit_events WHEN NEW.event='inbox_evaluated' BEGIN SELECT RAISE(ABORT,'audit unavailable'); END;",
    )
    expect((await call(path(), await input({ reviewSeconds: 90 }))).status).toBe(503)
    expect(await view()).toMatchObject({ revision: 0, saved: null })
    expect((await summary()).reviewEffort).toEqual(noMeasurement)
  })
  it('reads at most the latest fifty evaluations in one read batch without per-item queries', async () => {
    for (let n = 1; n <= 51; n++) await label(n, 60)
    let prepares = 0,
      batches = 0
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
              if (k === 'prepare')
                return (...args: Parameters<D1DatabaseSession['prepare']>) => {
                  prepares++
                  return s.prepare(...args)
                }
              if (k === 'batch')
                return (...args: Parameters<D1DatabaseSession['batch']>) => {
                  batches++
                  return s.batch(...args)
                }
              const value = Reflect.get(s, k, s)
              return typeof value === 'function' ? value.bind(s) : value
            },
          })
        }
      },
    })
    const result = await evaluationSummary({ ...local, DB: database }, ids.tenant, 30)
    expect(result).toMatchObject({
      labeled: 51,
      inspected: 50,
      sampleLimit: 50,
      truncated: true,
      reviewEffort: { sample: 50, medianSeconds: 60, measurement: 'self_report' },
    })
    expect(prepares).toBe(2)
    expect(batches).toBe(1)
  })
})
