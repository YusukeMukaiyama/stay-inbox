import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg } from './fixtures'
import { lineLanguageView, prepareLineLanguage, protectLineValues } from '../src/managed/line-language'
import { notificationCard, cardTexts } from '../src/managed/line-presentation'
import { structureNotification } from '../src/managed/notification-structure'
import type { ManagedEnv } from '../src/managed/types'
import { quota } from '../src/managed/db'

beforeEach(async () => {
  await seed('draft_only')
})
afterEach(async () => {
  vi.restoreAllMocks()
  await reset()
})
const lines = (guest: string) => [
  'Reservation for Synthetic',
  'For your protection and safety, always communicate through Airbnb.',
  'Synthetic Guest',
  'Booker',
  guest,
  'Reply',
  'You can also respond by replying directly to this email.',
  'Synthetic House',
  'House hosted by Synthetic Host',
  'Check-in',
  'Friday',
  'October 9, 2026',
  '4:00 PM',
  'Checkout',
  'Sunday',
  'October 11, 2026',
  '11:00 AM',
  'Guests',
  '2 adults',
  'Get the app.',
  'The fastest, easiest way to Airbnb.',
  'Airbnb Ireland UC, 8 Hanover Quay, Dublin 2, Ireland',
  'Update your email preferences to choose which emails you get or unsubscribe from this type of email.',
]
async function content(
  guest = 'May we check in early?',
  draft = 'Check-in is at 16:00. Do not enter during cleaning.',
) {
  const raw = lines(guest)
  return seedInbox('draft_only', ids.item, 'bilingual', Date.now(), {
    body: raw.join('\n'),
    structure: structureNotification(raw),
    draft,
  })
}
function model(accept = true) {
  const run = vi.fn(async (_name: string, input: unknown) => {
    const p = input as { response_format: { json_schema: { name: string } }; messages: { content: string }[] }
    const payload = JSON.parse(p.messages[1].content) as { jobs: { id: string; original: string }[] }
    const out = p.response_format.json_schema.name.endsWith('review')
      ? { checks: payload.jobs.map(j => ({ id: j.id, faithful: accept, complete: accept, japanese: true })) }
      : {
          translations: payload.jobs.map(j => ({
            id: j.id,
            text:
              j.id === 'guest'
                ? '早く入室できますか？'
                : j.original
                    .replace('Check-in is at ', 'チェックインは')
                    .replace('. Do not enter during cleaning.', 'です。清掃中は入室しないでください。'),
          })),
        }
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] }
  })
  return { run, env: { ...cfg, AI: { run } } as unknown as ManagedEnv }
}
it('prepares and independently checks Japanese readings, preserves the approved reply and copies the displayed guest-language text', async () => {
  const c = await content(),
    m = model(),
    originalDraft = c.draft
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic House')
  expect(c.lineLanguage.status).toBe('ready')
  expect(m.run).toHaveBeenCalledTimes(2)
  const view = await lineLanguageView(c)
  expect(view).toMatchObject({
    original: 'May we check in early?',
    guestJa: '早く入室できますか？',
    replyJa: 'チェックインは16:00です。清掃中は入室しないでください。',
    japanese: false,
  })
  const card = notificationCard({
    origin: cfg.APP_ORIGIN,
    inboxId: ids.item,
    propertyName: 'Synthetic',
    receivedAt: 1000,
    reason: 'draft_only',
    urgent: false,
    draft: c.draft,
    draftAllowed: true,
    ready: true,
    language: view,
  })
  const text = cardTexts(card.contents.body).join('\n')
  expect(text.indexOf(view!.original)).toBeLessThan(text.indexOf(view!.guestJa))
  expect(text.indexOf(view!.replyJa)).toBeLessThan(text.indexOf(c.draft))
  expect(JSON.stringify(card)).toContain('ゲスト向け返信をコピー')
  expect(c.draft).toBe(originalDraft)
  await lineLanguageView(c)
  expect(m.run).toHaveBeenCalledTimes(2)
  c.draft += ' Changed.'
  expect((await lineLanguageView(c))!.replyJa).toBe('')
})
it('does not display an unverified translation when independent review rejects it', async () => {
  const c = await content(),
    m = model(false)
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic House')
  expect(c.lineLanguage.status).toBe('failed')
  expect((await lineLanguageView(c))!.replyJa).toBe('')
})
it('displays Japanese source and reply once without a translation request', async () => {
  const c = await content('チェックインは何時ですか？', 'チェックインは16時からです。'),
    m = model()
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic House')
  const view = await lineLanguageView(c)
  expect(view).toMatchObject({ japanese: true, guestJa: '', replyJa: c.draft })
  expect(m.run).not.toHaveBeenCalled()
  const card = notificationCard({
    origin: cfg.APP_ORIGIN,
    inboxId: ids.item,
    propertyName: 'Synthetic',
    receivedAt: 1000,
    reason: 'draft_only',
    urgent: false,
    draft: c.draft,
    draftAllowed: true,
    ready: true,
    language: view,
  })
  const text = cardTexts(card.contents.body).join('\n')
  expect(text.split(c.draft)).toHaveLength(2)
  expect(text.split(view!.original)).toHaveLength(2)
  expect(text).not.toContain('日本語訳')
})
it('does not expose unverified mail or authenticate an old translation against changed guest text', async () => {
  const c = await content(),
    m = model()
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic House')
  c.authenticated = false
  expect(await lineLanguageView(c)).toBeNull()
  c.authenticated = true
  c.body = c.body.replace('early?', 'at midnight?')
  expect((await lineLanguageView(c))!.guestJa).toBe('')
})
it('keeps private values opaque to translation and rejects a missing, changed or repeated value token', () => {
  const p = protectLineValues(
    [{ id: 'reply', original: 'Use secret-pass at 16:00. Contact owner@example.test.' }],
    ['secret-pass'],
  )
  const original = p.jobs[0].original
  expect(original).not.toContain('secret-pass')
  expect(original).not.toContain('16:00')
  expect(original).not.toContain('owner@example.test')
  expect(p.restore(original, original)).toContain('secret-pass at 16:00')
  expect(() => p.restore(original, '省略しました。')).toThrow()
  expect(() => p.restore(original, original + original)).toThrow()
})

it('stops before the independent model review if intake stops during translation', async () => {
  const c = await content(),
    m = model()
  let active = true
  const original = m.run.getMockImplementation()!
  m.run.mockImplementation(async (...args) => {
    const result = await original(...args)
    active = false
    return result
  })
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic', {}, async () => active)
  expect(c.lineLanguage.status).toBe('failed')
  expect(m.run).toHaveBeenCalledTimes(1)
})

it('does not call a provider beyond the existing daily budget or for oversized text', async () => {
  const c = await content(),
    m = model()
  await quota(cfg, ids.tenant, 'draft_calls', 30, 30)
  expect((await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic')).status).toBe('failed')
  expect(m.run).not.toHaveBeenCalled()
})

it('recovers one transient translation failure within the existing daily budget', async () => {
  const c = await content(),
    m = model()
  m.run.mockRejectedValueOnce(Error('provider temporarily unavailable: private data'))
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic')
  expect(c.lineLanguage.status).toBe('ready')
  expect(m.run).toHaveBeenCalledTimes(3)
  expect((await lineLanguageView(c))!.replyJa).toContain('清掃中は入室しないでください')
})
it('stores only bounded failure metadata and never retries a rejected translation', async () => {
  const c = await content(),
    m = model(false)
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic')
  expect(c.lineLanguage).toMatchObject({
    status: 'failed',
    failure: { stage: 'review', reason: 'review_rejected', calls: 2 },
  })
  expect(m.run).toHaveBeenCalledTimes(2)
  expect(JSON.stringify(c.lineLanguage)).not.toContain(c.draft)
})
it('does not spend extra retry calls when the translation budget is exhausted', async () => {
  const c = await content(),
    m = model()
  await quota(cfg, ids.tenant, 'draft_calls', 30, 28)
  m.run.mockRejectedValueOnce(Error('transient'))
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic')
  expect(c.lineLanguage).toMatchObject({ status: 'failed', failure: { reason: 'quota_exhausted', calls: 1 } })
  expect(m.run).toHaveBeenCalledTimes(1)
})
it('never retries malformed output and records its phase without the output text', async () => {
  const c = await content(),
    m = model()
  m.run.mockResolvedValueOnce({ choices: [{ finish_reason: 'stop', message: { content: 'private-invalid-json' } }] })
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic')
  expect(c.lineLanguage).toMatchObject({
    status: 'failed',
    failure: { stage: 'translate', reason: 'invalid_output', calls: 1 },
  })
  expect(m.run).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(c.lineLanguage)).not.toContain('private-invalid-json')
})
it('retries a transient independent-review failure without regenerating the translation', async () => {
  const c = await content(),
    m = model(),
    original = m.run.getMockImplementation()!
  m.run.mockImplementationOnce(original).mockRejectedValueOnce(Error('transient'))
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic')
  expect(c.lineLanguage.status).toBe('ready')
  expect(m.run).toHaveBeenCalledTimes(3)
})
it('does not retry provider failure when intake is stopped during the first call', async () => {
  const c = await content(),
    m = model()
  let active = true
  m.run.mockImplementation(async () => {
    active = false
    throw Error('transient')
  })
  c.lineLanguage = await prepareLineLanguage(m.env, ids.tenant, c, 'Synthetic', {}, async () => active)
  expect(c.lineLanguage).toMatchObject({ status: 'failed', failure: { reason: 'scope_changed', calls: 1 } })
  expect(m.run).toHaveBeenCalledTimes(1)
})
