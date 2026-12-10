import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, ids, betaEnv, lineProviders, seedRoutedLine, dispatchRoutedLine } from './fixtures'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { inboxAad, open } from '../src/managed/crypto'
import worker from '../src/managed/index'
import type { ManagedEnv, Inbox, Content } from '../src/managed/types'
let local: ManagedEnv
beforeEach(async () => {
  await seed('draft_only')
  local = await betaEnv()
  await seedRoutedLine(local)
})
afterEach(async () => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  await reset()
})
const sync = async () => {
  const result = await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_obj, state) =>
    new MailboxCoordinator(state, local).sync(ids.connection),
  )
  if (result.ok) await dispatchRoutedLine(local)
  return result
}
const get = async (path: string) =>
  worker.fetch(
    new Request(local.APP_ORIGIN + path, {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    local,
  )
async function addParking() {
  await env.DB.prepare(
    "INSERT INTO faq_versions(tenant_id,property_id,revision,faq_id,language,category,patterns_json,template,auto_send_ok,approved_by,created_at) VALUES(?,?,1,'parking','en','parking',?, 'One parking space is available.',0,?,?)",
  )
    .bind(ids.tenant, ids.property, JSON.stringify(['parking space', 'parking available']), ids.user, Date.now())
    .run()
}
// Both FAQs answer; with review, the model is not confident the parking part is covered.
function providers(review = false) {
  return lineProviders({
    body: 'What is the Wi-Fi password? Is parking available?',
    classification: { faqs: ['wifi', 'parking'], uncertainParts: review ? [1] : [] },
  })
}
it('recovers a multi-question inquiry with two grounded FAQs, saved evidence and one LINE notification', async () => {
  await addParking()
  const p = providers()
  expect(await sync()).toEqual({ ok: true })
  expect(await sync()).toEqual({ ok: true })
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!,
    content = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(row).toMatchObject({ status: 'draft_only', reason: 'draft_only' })
  expect(new Set(content.replySupport?.faqIds)).toEqual(new Set(['wifi', 'parking']))
  expect(content.draft).toContain('Wi-Fi: Guest / private-password')
  expect(content.draft).toContain('One parking space is available.')
  expect(p.line).toHaveLength(1)
  expect(p.line[0].body).toContain('確認済みの物件情報に基づく返信案です。')
  expect(p.line[0].body).toContain('One parking space')
  const shown = (await (await get('/api/inbox/' + row.id)).json()) as {
    evidence: { current: boolean; sources: unknown[]; edited: boolean; reviewQuestions: string[] }
  }
  expect(shown.evidence).toMatchObject({ current: true, edited: false, reviewQuestions: [] })
  expect(shown.evidence.sources).toHaveLength(2)
  expect(p.sends).toEqual([])
  expect(p.requests.some(r => /\/drafts/.test(r.url))).toBe(false)
  const decision = (await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='decision'").first<{
    decision_json: string
  }>())!
  expect(decision.decision_json).not.toContain('What is the Wi-Fi')
  expect(row.decision_json).not.toContain('What is the Wi-Fi')
})
it('shows uncertain coverage as concrete review points, never a ready answer or completed response', async () => {
  await addParking()
  const p = providers(true)
  await sync()
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!,
    c = (await open(local, inboxAad(row), row.content_cipher!)) as Content
  expect(row).toMatchObject({ status: 'review', reason: 'supported_review' })
  expect(c.draft).toContain('One parking space')
  expect(c.replySupport?.reviewParts).toEqual([1])
  const dto = (await (await get('/api/inbox/' + row.id)).json()) as { evidence: { reviewQuestions: string[] } }
  expect(dto.evidence.reviewQuestions).toEqual(['Is parking available?'])
  expect(p.line[0].body).toContain('確認すること')
  expect(p.line[0].body).not.toContain('返信案ができました')
  const auth = await seedAuth()
  expect(
    await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
      new MailboxCoordinator(state, local).saveDraft(auth, row.id, c.draft),
    ),
  ).toEqual({ ok: true })
  expect(await env.DB.prepare('SELECT handled_at FROM inbox_metrics WHERE inbox_id=?').bind(row.id).first()).toEqual({
    handled_at: null,
  })
})
async function seedAuth() {
  const { hash } = await import('../src/managed/crypto')
  return {
    tenantId: ids.tenant,
    userId: ids.user,
    role: 'owner' as const,
    sessionHash: await hash('session-owner-00000000000000000000000000000'),
    csrf: 'csrf-owner',
  }
}
it('keeps old source versions inspectable and flags changed property facts', async () => {
  const p = lineProviders()
  await sync()
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
  await env.DB.prepare('UPDATE properties SET config_revision=2,facts_revision=2 WHERE id=?').bind(ids.property).run()
  const dto = (await (await get('/api/inbox/' + row.id)).json()) as {
    evidence: { current: boolean; sources: { answer: string }[] }
  }
  expect(dto.evidence.current).toBe(false)
  expect(dto.evidence.sources[0].answer).toContain('private-password')
  expect(p.sends).toEqual([])
})
it('retains the initial evidence after a manual edit without claiming the edit was source-verified', async () => {
  lineProviders()
  await sync()
  const row = (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!,
    auth = await seedAuth()
  await runInDurableObject(env.MAILBOX.getByName(ids.connection), (_o, state) =>
    new MailboxCoordinator(state, local).saveDraft(auth, row.id, 'Human addition to original answer'),
  )
  const dto = (await (await get('/api/inbox/' + row.id)).json()) as {
    evidence: { edited: boolean; sources: { answer: string }[] }
  }
  expect(dto.evidence.edited).toBe(true)
  expect(dto.evidence.sources[0].answer).not.toContain('Human addition')
})
