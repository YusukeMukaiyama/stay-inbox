import { env } from 'cloudflare:workers'
import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg } from './fixtures'
import { prepareInquiryNotification } from '../src/managed/line-notifications'
import { cardTexts } from '../src/managed/line-presentation'
import { assessNotificationIntent } from '../src/managed/notification-intent'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { inbox } from '../src/managed/db'
import { ContentSchema, type Content } from '../src/managed/types'
import { open, inboxAad } from '../src/managed/crypto'

const questionsOnly = () =>
  ({
    ...cfg,
    LINE_QUESTIONS_ONLY_ENABLED: 'true',
    REFERENCE_REPLIES_ENABLED: 'true',
    JEV_MODEL: 'jev-1.13.0',
    TYPESAFE_API_KEY: 'synthetic-only',
  }) as typeof cfg
const lines = (text: string) => [
  'Reservation for Synthetic',
  'For your protection and safety, always communicate through Airbnb.',
  'Synthetic Guest',
  'Booker',
  text,
  'Reply',
  'You can also respond by replying directly to this email.',
  'Synthetic House',
  'House hosted by Synthetic Host',
  'Check-in',
  'October 20, 2026',
  '4:00 PM',
  'Check-out',
  'October 22, 2026',
  '10:00 AM',
  'Guests',
  '2 adults',
]
// The judgment replaced by a fixed answer: this test is about what the delivery gate does with it.
async function intentFor(content: Content, answer: string, act: string) {
  const fetchFn: typeof fetch = async (_input, init) => {
    const q = JSON.parse(String(init?.body)).questions
    return Response.json({
      model: 'jev-1.13.0',
      usage: { input_tokens: 1, output_tokens: 0 },
      answers: Object.fromEntries(
        Object.entries(q).map(([id, raw]) => {
          const keys = Object.keys((raw as { criteria: Record<string, string> }).criteria)
          const choice = id === 'notification_intent' ? answer : id === 'speech_act' ? act : 'open_or_absent'
          return [
            id,
            {
              type: 'choice',
              choice,
              confidence: 1,
              probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? 1 : 0])),
            },
          ]
        }),
      ),
    })
  }
  return assessNotificationIntent(questionsOnly(), structuredViews(content.body, content.structure), fetchFn)
}
async function stored(text: string, warnings: string[], answer: string, act: string) {
  const l = lines(text)
  const base: Partial<Content> = {
    body: l.join('\n'),
    structure: structureNotification(l, warnings),
    draft: '',
    draftSource: 'none',
    airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/1',
    listingId: '1',
  }
  const probe = { ...base, authenticated: true } as Content
  await seedInbox('review', ids.item, 'boundary', Date.now(), {
    ...base,
    notificationIntent: await intentFor(probe, answer, act),
  })
  const item = await inbox(questionsOnly(), ids.tenant, ids.item)
  return {
    item,
    content: ContentSchema.parse(await open(questionsOnly(), inboxAad(item), item.content_cipher!)),
  }
}
beforeEach(async () => {
  await seed('draft_only')
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => {
      throw Error('external_disabled')
    }),
  )
})
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
// 2026-10-30: "we have arrived, may we check in now?" reached the host only as an operator mail
// because the sender blocks could not be bounded, although the judgment was sure a reply was needed.
it('delivers an attention card, never a reference reply, when only the message boundary is uncertain', async () => {
  const { item, content } = await stored(
    'We have arrived. Is it OK to check in now?',
    ['message_boundary_ambiguous'],
    'attention',
    'attention',
  )
  const prepared = await prepareInquiryNotification(questionsOnly(), item, content)
  expect(prepared.decision).toBe('reference')
  expect(prepared.referenceEligible).toBe(false)
  expect(prepared.reference).toBeNull()
  expect(cardTexts(prepared.card.contents.header).join(' ')).toContain('判定保留')
  expect(JSON.stringify(prepared.card)).not.toContain('Is it OK to check in now')
  expect(await env.DB.prepare('SELECT COUNT(*) AS n FROM line_outbox').first()).toEqual({ n: 0 })
  expect(fetch).not.toHaveBeenCalled()
})
it('still keeps an uncertain-boundary thanks silent, and any other warning on the operator path', async () => {
  const thanks = await stored('Thank you so much!', ['message_boundary_ambiguous'], 'no_request', 'social_update')
  expect((await prepareInquiryNotification(questionsOnly(), thanks.item, thanks.content)).decision).toBe('operator')
  await reset()
  await seed('draft_only')
  const other = await stored('We have arrived. Is it OK to check in now?', ['other_warning'], 'attention', 'attention')
  expect((await prepareInquiryNotification(questionsOnly(), other.item, other.content)).decision).toBe('operator')
})
