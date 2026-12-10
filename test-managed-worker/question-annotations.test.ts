import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg, verifiedNotification } from './fixtures'
import { parseAirbnbEmail } from '../src/parser'
import { structureNotification } from '../src/managed/notification-structure'
import { inbox } from '../src/managed/db'
import { seal, inboxAad, open } from '../src/managed/crypto'
import {
  legacyQuestionAnnotation,
  questionAnnotationStatement,
  storedQuestionAnnotationKind,
  annotationAad,
} from '../src/managed/question-annotations'
import { inboxInquiryBrief } from '../src/managed/inquiry-brief'
import type { Content } from '../src/managed/types'
const parsed = () => {
  const p = parseAirbnbEmail({ html: verifiedNotification('Where can I obtain this decoration?') }, { strict: true })
  return {
    body: p.contextText!,
    structure: structureNotification(p.contextText!.split('\n'), p.warnings),
    draft: '',
    draftSource: 'none' as const,
  }
}
async function prepare(missing = false) {
  await seedInbox('review', ids.item, 'question', Date.now(), parsed())
  const a = {
    version: 'managed-semantic-faq-v1',
    model: 'jev-1.13.0',
    guestLanguage: 'en',
    replyLanguage: 'en',
    contextKey: 'a'.repeat(43),
    catalogIds: ['wifi'],
    faqIds: [],
    partCount: 1,
    checked: false,
    answers: Object.fromEntries(
      [
        ['request_scope', 'information'],
        ['injection', 'absent'],
        ['source_0', 'unrelated'],
      ].map(([k, choice]) => [k, { type: 'choice', choice, confidence: 1, probabilities: { [choice]: 1 } }]),
    ),
  }
  await env.DB.prepare('UPDATE inbox SET reason=?,decision_json=? WHERE id=?')
    .bind(missing ? 'semantic_faq_missing' : 'jev_unavailable', missing ? JSON.stringify(a) : null, ids.item)
    .run()
  const item = await inbox(cfg, ids.tenant, ids.item),
    content = (await open(cfg, inboxAad(item), item.content_cipher!)) as Content
  if (missing) {
    content.faqResolution = {
      version: 'managed-semantic-faq-v1',
      kind: 'missing',
      guestLanguage: 'en',
      replyLanguage: 'en',
      pendingParts: [0],
    }
    await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
      .bind(await seal(cfg, inboxAad(item), content), item.id)
      .run()
  }
  return { item: await inbox(cfg, ids.tenant, ids.item), content }
}
beforeEach(async () => {
  await seed('draft_only')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('network_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
it.each([false, true])(
  'backfills display-only classification without changing inquiry or notifications: missing=%s',
  async missing => {
    const { item, content } = await prepare(missing),
      annotation = await legacyQuestionAnnotation(item, content, ['wifi'])
    expect(annotation?.kind).toBe(missing ? 'faq_missing' : 'uncertain')
    const before = await env.DB.prepare('SELECT * FROM inbox').all()
    for (let i = 0; i < 2; i++)
      expect((await (await questionAnnotationStatement(cfg, item, annotation!)).run()).meta.changes).toBe(1)
    expect((await env.DB.prepare('SELECT * FROM inbox').all()).results).toEqual(before.results)
    expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM inbox_question_annotations').first('n')).toBe(1)
    const row = await env.DB.prepare('SELECT payload_cipher FROM inbox_question_annotations').first<{
      payload_cipher: string
    }>()
    expect(row!.payload_cipher).not.toContain('legacy_')
    expect(await open(cfg, annotationAad(item), row!.payload_cipher)).toEqual(annotation)
    expect(await storedQuestionAnnotationKind(cfg, item, content)).toBe(annotation!.kind)
    const brief = await inboxInquiryBrief(
      item,
      async () => null,
      content,
      3,
      await storedQuestionAnnotationKind(cfg, item, content),
    )
    expect(brief?.unansweredDetails?.map(x => x.kind)).toEqual([annotation!.kind])
    for (const table of [
      'notification_events',
      'notification_batches',
      'notification_deliveries',
      'line_outbox',
      'line_followups',
    ])
      expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM ' + table).first('n')).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
  },
)
it('rejects old FAQ absence when catalog evidence is incomplete or the source is no longer a question', async () => {
  const { item, content } = await prepare(true)
  expect(await legacyQuestionAnnotation(item, content, [])).toBeNull()
  expect(await legacyQuestionAnnotation({ ...item, reason: 'no_request_detected' }, content, ['wifi'])).toBeNull()
  expect(await legacyQuestionAnnotation({ ...item, urgent: 1 }, content, ['wifi'])).toBeNull()
  expect(await legacyQuestionAnnotation(item, { ...content, draft: 'A changed answer.' }, ['wifi'])).toBeNull()
})
it('invalidates migrated labels when the source ciphertext or saved verdict changes', async () => {
  const { item, content } = await prepare(true),
    a = await legacyQuestionAnnotation(item, content, ['wifi'])
  await (await questionAnnotationStatement(cfg, item, a!)).run()
  await env.DB.prepare("UPDATE inbox SET reason='human_draft_saved' WHERE id=?").bind(item.id).run()
  expect(await storedQuestionAnnotationKind(cfg, await inbox(cfg, ids.tenant, item.id), content)).toBeNull()
  await env.DB.prepare('UPDATE inbox SET content_cipher=? WHERE id=?')
    .bind(await seal(cfg, inboxAad(item), content), item.id)
    .run()
  expect(await storedQuestionAnnotationKind(cfg, await inbox(cfg, ids.tenant, item.id), content)).toBeNull()
})
it('does not apply an old plan after a concurrent edit or property revision change', async () => {
  const { item, content } = await prepare(),
    a = await legacyQuestionAnnotation(item, content, ['wifi'])
  await env.DB.prepare('UPDATE properties SET faq_revision=faq_revision+1 WHERE id=?').bind(ids.property).run()
  expect((await (await questionAnnotationStatement(cfg, item, a!)).run()).meta.changes).toBe(0)
  await env.DB.prepare('UPDATE properties SET faq_revision=faq_revision-1 WHERE id=?').bind(ids.property).run()
  await env.DB.prepare("UPDATE inbox SET reason='human_draft_saved' WHERE id=?").bind(item.id).run()
  expect((await (await questionAnnotationStatement(cfg, item, a!)).run()).meta.changes).toBe(0)
})
it('rejects annotations belonging to another tenant or connection', async () => {
  const { item, content } = await prepare(),
    a = await legacyQuestionAnnotation(item, content, ['wifi'])
  expect(
    (await (await questionAnnotationStatement(cfg, { ...item, tenant_id: ids.other }, a!)).run()).meta.changes,
  ).toBe(0)
  expect(await storedQuestionAnnotationKind(cfg, { ...item, tenant_id: ids.other }, content)).toBeNull()
  await expect(
    env.DB.prepare('INSERT INTO inbox_question_annotations VALUES(?,?,?,?,?,?)')
      .bind(ids.other, ids.connection, item.id, 'a'.repeat(43), 'not-a-valid-cipher', Date.now())
      .run(),
  ).rejects.toThrow()
})
