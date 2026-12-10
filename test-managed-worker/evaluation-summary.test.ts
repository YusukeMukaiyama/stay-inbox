import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/managed/index'
import { cfg, ids, seed, seedInbox } from './fixtures'
import { inboxAad, seal } from '../src/managed/crypto'
import type { ManagedEnv, Auth, Inbox } from '../src/managed/types'
import { evaluationSnapshot, saveInboxEvaluation, EvaluationInput } from '../src/managed/inbox-evaluation'

const local: ManagedEnv = {
  ...cfg,
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
let auth: Auth
const call = (path: string, body?: unknown, viewer = false) =>
  worker.fetch(
    new Request(cfg.APP_ORIGIN + path, {
      method: body === undefined ? 'GET' : 'PUT',
      headers: {
        cookie:
          '__Host-managed_session=' +
          (viewer ? 'session-viewer-0000000000000000000000000000' : 'session-owner-00000000000000000000000000000'),
        origin: cfg.APP_ORIGIN,
        'x-csrf-token': viewer ? 'csrf-viewer' : 'csrf-owner',
        'content-type': 'application/json',
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    local,
  )
beforeEach(async () => {
  auth = await seed('draft_only')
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
async function label(
  n: number,
  kind = 'faq_answerable',
  quality = 'correct',
  prepared: string | undefined = 'Prepared answer',
  versionsMatch = true,
  direct = false,
) {
  const id = 'aaaaaaaa-aaaa-4aaa-8aaa-' + String(n).padStart(12, '0')
  const content = await seedInbox('review', id, 'message-' + n, Date.now(), { preparedDraft: prepared })
  if (!versionsMatch) await env.DB.prepare('UPDATE inbox SET config_revision=0 WHERE id=?').bind(id).run()
  if (direct) {
    // Build a large fixture through the guarded domain API; do not weaken production HTTP rate limits.
    const row = (await env.DB.prepare('SELECT * FROM inbox WHERE id=?').bind(id).first<Inbox>())!,
      view = (await evaluationSnapshot(local, row)).dto
    await saveInboxEvaluation(
      local,
      auth,
      row,
      EvaluationInput.parse({
        sourceKey: view.sourceKey,
        expectedRevision: view.revision,
        label: kind,
        expectedFaqId: kind === 'faq_answerable' ? 'wifi' : null,
        draftQuality: quality,
      }),
    )
  } else {
    const view = (await (await call('/api/inbox/' + id + '/evaluation')).json()) as {
      sourceKey: string
      revision: number
    }
    expect(
      (
        await call('/api/inbox/' + id + '/evaluation', {
          sourceKey: view.sourceKey,
          expectedRevision: view.revision,
          label: kind,
          expectedFaqId: kind === 'faq_answerable' ? 'wifi' : null,
          draftQuality: quality,
        })
      ).status,
    ).toBe(200)
  }
  return { id, content }
}
describe('human evaluation summary', () => {
  it('has no accuracy denominator until a person has labeled a measured case', async () => {
    await seedInbox()
    const response = await call('/api/evaluation-summary')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      retained: 1,
      labeled: 0,
      inspected: 0,
      truncated: false,
      faqDrafts: { eligible: 0, correct: 0, incorrect: 0, none: 0, unrated: 0 },
    })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('excludes stale sources, changed versions and old unmeasured replies from the denominator', async () => {
    await seedInbox()
    await label(1)
    await label(2, 'faq_answerable', 'no_draft', '')
    await label(3, 'faq_answerable', 'incorrect')
    await label(4, 'human_required', 'no_draft', '')
    await label(5, 'unknown', 'no_draft', '')
    await label(6, 'not_question', 'incorrect')
    await label(7, 'faq_answerable', 'correct', 'Prepared answer', false)
    const old = await label(8, 'faq_answerable', 'unknown', undefined)
    // Explicitly remove the optional baseline; undefined as an argument uses the helper default.
    delete old.content.preparedDraft
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(
        await seal(local, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: old.id }), old.content),
        old.id,
      )
      .run()
    const oldView = (await (await call('/api/inbox/' + old.id + '/evaluation')).json()) as {
      sourceKey: string
      revision: number
    }
    expect(
      (
        await call('/api/inbox/' + old.id + '/evaluation', {
          sourceKey: oldView.sourceKey,
          expectedRevision: oldView.revision,
          label: 'faq_answerable',
          expectedFaqId: 'wifi',
          draftQuality: 'unknown',
        })
      ).status,
    ).toBe(200)
    const stale = await label(9)
    stale.content.body = 'Changed inquiry'
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(
        await seal(
          local,
          inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: stale.id }),
          stale.content,
        ),
        stale.id,
      )
      .run()
    const before = await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first()
    const response = await call('/api/evaluation-summary')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      retained: 10,
      labeled: 9,
      inspected: 9,
      truncated: false,
      excluded: { stale: 1, versionsChanged: 1, unmeasured: 1, unreadable: 0 },
      labels: { faq_answerable: 3, faq_missing: 0, human_required: 1, not_question: 1, unknown: 1 },
      faqDrafts: { eligible: 3, correct: 1, incorrect: 1, none: 1, unrated: 0 },
      nonFaqWithDraft: 1,
    })
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM audit_events').first()).toEqual(before)
    expect(fetch).not.toHaveBeenCalled()
  })
  it('counts valid use and reply self-reports separately, including legacy unrecorded and unmeasured quality', async () => {
    const first = await label(1, 'unknown', 'unknown')
    const legacy = await label(2)
    const old = await label(3, 'unknown', 'unknown')
    delete old.content.preparedDraft
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(
        await seal(local, inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: old.id }), old.content),
        old.id,
      )
      .run()
    for (const [id, use, quality] of [
      [first.id, 'edited', 'unknown'],
      [old.id, 'not_used', 'unknown'],
    ] as const) {
      const dto = (await (await call('/api/inbox/' + id + '/evaluation')).json()) as {
        sourceKey: string
        revision: number
      }
      expect(
        (
          await call('/api/inbox/' + id + '/evaluation', {
            sourceKey: dto.sourceKey,
            expectedRevision: dto.revision,
            label: 'unknown',
            expectedFaqId: null,
            draftQuality: quality,
            replyUsage: { use, reason: 'unrecorded', airbnbReply: 'replied' },
            reviewSeconds: 12,
          })
        ).status,
      ).toBe(200)
    }
    expect(await (await call('/api/evaluation-summary')).json()).toMatchObject({
      usage: {
        sample: 3,
        use: { unchanged: 0, edited: 1, not_used: 1, unrecorded: 1 },
        airbnbReply: { replied: 2, not_replied: 0, unrecorded: 1 },
        measurement: 'self_report',
      },
      reviewEffort: { sample: 2, medianSeconds: 12 },
      excluded: { unmeasured: 1 },
      faqDrafts: { eligible: 1, correct: 1 },
    })
    expect(legacy.id).toBeTruthy()
    expect(fetch).not.toHaveBeenCalled()
  })
  it('retains the original grade after a human edits the draft, with no text in its output', async () => {
    const item = await label(1)
    item.content.draft = 'guest@example.test revised reply'
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(
        await seal(
          local,
          inboxAad({ tenant_id: ids.tenant, connection_id: ids.connection, id: item.id }),
          item.content,
        ),
        item.id,
      )
      .run()
    const response = await call('/api/evaluation-summary'),
      value = await response.json()
    expect(value).toMatchObject({ faqDrafts: { eligible: 1, correct: 1 }, excluded: { stale: 0 } })
    expect(JSON.stringify(value)).not.toMatch(/guest@example|Prepared answer|private-password|Wi-Fi/)
  })
  it('does not count an undecided quality grade as a wrong answer or in the percentage denominator', async () => {
    await label(1, 'faq_answerable', 'unknown')
    expect(await (await call('/api/evaluation-summary')).json()).toMatchObject({
      labels: { faq_answerable: 1 },
      faqDrafts: { eligible: 0, correct: 0, incorrect: 0, none: 0, unrated: 1 },
    })
  })
  it('counts a non-question label when both the original and current property are unbound', async () => {
    await seedInbox('review', ids.item, 'unbound', Date.now(), { draft: '', preparedDraft: '' })
    await env.DB.prepare(
      'UPDATE inbox SET property_id=NULL,config_revision=NULL,facts_revision=NULL,faq_revision=NULL,faq_id=NULL WHERE id=?',
    )
      .bind(ids.item)
      .run()
    const view = (await (await call('/api/inbox/' + ids.item + '/evaluation')).json()) as {
      sourceKey: string
      revision: number
    }
    expect(
      (
        await call('/api/inbox/' + ids.item + '/evaluation', {
          sourceKey: view.sourceKey,
          expectedRevision: view.revision,
          label: 'not_question',
          expectedFaqId: null,
          draftQuality: 'no_draft',
        })
      ).status,
    ).toBe(200)
    expect(await (await call('/api/evaluation-summary')).json()).toMatchObject({
      labels: { not_question: 1 },
      excluded: { versionsChanged: 0 },
      faqDrafts: { eligible: 0 },
    })
  })
  it('requires an owner and a retained 1–30 day window, isolates organizations and excludes expired mail', async () => {
    await label(1)
    expect((await call('/api/evaluation-summary', undefined, true)).status).toBe(403)
    for (const days of ['0', '31', '2.5', 'abc'])
      expect((await call('/api/evaluation-summary?days=' + days)).status).toBe(400)
    await env.DB.prepare("UPDATE memberships SET role='reviewer' WHERE tenant_id=? AND user_id=?")
      .bind(ids.tenant, ids.user)
      .run()
    expect((await call('/api/evaluation-summary')).status).toBe(403)
    await env.DB.prepare("UPDATE memberships SET role='owner' WHERE tenant_id=? AND user_id=?")
      .bind(ids.tenant, ids.user)
      .run()
    await env.DB.prepare("INSERT INTO memberships(tenant_id,user_id,role) VALUES(?,?,'owner')")
      .bind(ids.other, ids.user)
      .run()
    await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.other, ids.user).run()
    expect(await (await call('/api/evaluation-summary')).json()).toMatchObject({ retained: 0, labeled: 0 })
    await env.DB.prepare('UPDATE sessions SET tenant_id=? WHERE user_id=?').bind(ids.tenant, ids.user).run()
    await env.DB.prepare('UPDATE inbox SET expires_at=1').run()
    expect(await (await call('/api/evaluation-summary')).json()).toMatchObject({ retained: 0, labeled: 0 })
  })
  it('bounds work to 50 labels and explicitly reports that the sample is incomplete', async () => {
    for (let n = 1; n <= 51; n++) await label(n, 'faq_answerable', 'correct', 'Prepared answer', true, true)
    expect(await (await call('/api/evaluation-summary')).json()).toMatchObject({
      labeled: 51,
      inspected: 50,
      sampleLimit: 50,
      truncated: true,
      faqDrafts: { eligible: 50, correct: 50 },
    })
    expect(fetch).not.toHaveBeenCalled()
  })
  it('handles unreadable records without exposing errors or treating them as correct', async () => {
    await label(1)
    await env.DB.prepare("UPDATE inbox SET content_cipher='unreadable-private-secret' ").run()
    const response = await call('/api/evaluation-summary'),
      value = await response.json()
    expect(response.status).toBe(200)
    expect(value).toMatchObject({ excluded: { unreadable: 1 }, faqDrafts: { eligible: 0 } })
    expect(JSON.stringify(value)).not.toContain('unreadable-private-secret')
  })
})
