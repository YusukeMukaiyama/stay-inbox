import { env } from 'cloudflare:workers'
import { reset, runInDurableObject } from 'cloudflare:test'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { MailboxCoordinator } from '../src/managed/mailbox'
import { inboxAad, open } from '../src/managed/crypto'
import { observeReferenceReplyShadow, assessReferenceReplyShadow } from '../src/managed/reference-reply-shadow'
import { REFERENCE_SHADOW_END, ReferenceShadowRecord } from '../src/managed/reference-shadow-preview'
import { ids, seed, betaEnv, lineProviders, seedRoutedLine, dispatchRoutedLine } from './fixtures'
import type { ManagedEnv, Inbox, Content } from '../src/managed/types'
import worker from '../src/managed/index'

let local: ManagedEnv
beforeEach(async () => {
  vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2026-10-28T15:15:00Z'))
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
const row = async () => (await env.DB.prepare('SELECT * FROM inbox').first<Inbox>())!
const records = async () =>
  (
    await env.DB.prepare("SELECT decision_json FROM audit_events WHERE event='reference_reply_shadow'").all<{
      decision_json: string
    }>()
  ).results.map(r => ReferenceShadowRecord.parse(JSON.parse(r.decision_json)))

it('observes real ingestion once without changing the saved draft, normal LINE, provider calls or budgets', async () => {
  const providers = lineProviders({
    body: 'Could we have early check-in at 10 AM?',
    classification: { faq: 'none', request: 'decision' },
  })
  expect(await sync()).toEqual({ ok: true })
  const item = await row(),
    content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  expect(content).toMatchObject({ draft: '', draftSource: 'none' })
  expect(await records()).toEqual([
    expect.objectContaining({
      mode: 'shadow',
      liveDelivery: false,
      result: 'candidate',
      baseline: 'missing_faq',
      preview: expect.objectContaining({ kind: 'holding_only' }),
    }),
  ])
  expect(providers.line).toHaveLength(1)
  expect(providers.line[0].body).not.toContain('check the cleaning')
  const requestCount = providers.requests.length
  const budgets = (await env.DB.prepare('SELECT * FROM live_review_budgets ORDER BY metric').all()).results
  await Promise.all([
    observeReferenceReplyShadow(local, item, content),
    observeReferenceReplyShadow(local, item, content),
  ])
  expect(await records()).toHaveLength(1)
  expect(providers.requests).toHaveLength(requestCount)
  expect((await env.DB.prepare('SELECT * FROM live_review_budgets ORDER BY metric').all()).results).toEqual(budgets)
  expect(providers.sends).toEqual([])
})
it('rejects stale assessment/content rather than making missing FAQ a shortcut', async () => {
  lineProviders({ body: 'Could you provide cot linen?', classification: { faq: 'none', request: 'information' } })
  await sync()
  const item = await row(),
    content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  const changed = { ...content, body: content.body.replace('cot linen', 'a hairdryer') }
  expect((await assessReferenceReplyShadow(local, item, changed)).result).toBe('excluded')
})
it.each([
  ['Thanks!', 'no_request'],
  ['Can you help? We are locked out.', 'incident'],
] as const)('keeps social and urgent routes outside the reference experiment: %s', async (body, request) => {
  lineProviders({ body, classification: { faq: 'none', request } })
  await sync()
  expect(await records()).toEqual([expect.objectContaining({ result: 'excluded', preview: null })])
})
it('ends observation without enabling delivery and keeps management records out of the host audit API', async () => {
  lineProviders({ body: 'Could you provide cot linen?', classification: { faq: 'none', request: 'information' } })
  await sync()
  const item = await row(),
    content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  const response = await worker.fetch(
    new Request('https://app.example.test/api/audit', {
      headers: { cookie: '__Host-managed_session=session-owner-00000000000000000000000000000' },
    }),
    local,
  )
  expect(response.status).toBe(200)
  expect(await response.text()).not.toContain('reference_reply_shadow')
  await env.DB.prepare("DELETE FROM audit_events WHERE event='reference_reply_shadow'").run()
  vi.spyOn(Date, 'now').mockReturnValue(REFERENCE_SHADOW_END)
  await observeReferenceReplyShadow(local, item, content)
  expect(await records()).toHaveLength(0)
})

it('records unknown topics as checks only and never copies the guest question into the management log', async () => {
  lineProviders({
    body: 'Where can I buy origami paper for GuestSecretName?',
    classification: { faq: 'none', request: 'information' },
  })
  await sync()
  const saved = await records()
  expect(saved).toEqual([
    expect.objectContaining({
      result: 'checks_only',
      preview: expect.objectContaining({ reply: '', kind: 'checks_only' }),
    }),
  ])
  expect(JSON.stringify(saved)).not.toMatch(/origami|GuestSecretName/)
})

it('keeps ordinary ingestion and notification working when shadow persistence fails', async () => {
  await env.DB.exec(
    "CREATE TRIGGER fail_shadow BEFORE INSERT ON audit_events WHEN NEW.event='reference_reply_shadow' BEGIN SELECT RAISE(ABORT,'synthetic_shadow_failure'); END;",
  )
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const providers = lineProviders({
    body: 'Could you provide cot linen?',
    classification: { faq: 'none', request: 'information' },
  })
  expect(await sync()).toEqual({ ok: true })
  expect((await row()).reason).toBe('semantic_faq_missing')
  expect(providers.line).toHaveLength(1)
  expect(await records()).toHaveLength(0)
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('reference_reply_shadow_failed'))
})

it('does not record a candidate if the inquiry is resolved before observation commits', async () => {
  lineProviders({ body: 'Could you provide cot linen?', classification: { faq: 'none', request: 'information' } })
  await sync()
  const item = await row(),
    content = (await open(local, inboxAad(item), item.content_cipher!)) as Content
  await env.DB.prepare("DELETE FROM audit_events WHERE event='reference_reply_shadow'").run()
  await env.DB.prepare("UPDATE inbox SET status='closed' WHERE id=?").bind(item.id).run()
  await observeReferenceReplyShadow(local, item, content)
  expect(await records()).toHaveLength(0)
})
