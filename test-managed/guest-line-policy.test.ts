import { expect, it } from 'vitest'
import {
  canPrepareReference,
  checkoutLaundryReview,
  confirmedGuestQuestion,
  guestQuestionBasis,
  isPlainCheckoutReport,
  referenceRepliesEnabled,
} from '../src/managed/guest-line-policy'
import {
  assessNotificationIntent,
  assessNotificationIntentInContext,
  gateInHostContext,
  needsHostContext,
} from '../src/managed/notification-intent'
import { onlyBoundaryAmbiguity, structureNotification, structuredViews } from '../src/managed/notification-structure'
import type { Content, Inbox, ManagedEnv } from '../src/managed/types'

const config = {
  LINE_QUESTIONS_ONLY_ENABLED: 'true',
  REFERENCE_REPLIES_ENABLED: 'true',
  BETA_ENABLED: 'true',
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
  JEV_MODEL: 'jev-1.13.0',
  TYPESAFE_API_KEY: 'synthetic-only',
} as ManagedEnv
function content(text: string, warnings: string[] = []): Content {
  const lines = [
    'Reservation for Synthetic',
    'For your protection and safety, always communicate through Airbnb.',
    'Synthetic Guest',
    'Booker',
    ...text.split('\n'),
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
  return {
    body: lines.join('\n'),
    structure: structureNotification(lines, warnings),
    authenticated: true,
    draft: '',
    draftSource: 'none',
    subject: '',
    replyTo: '',
    rfcMessageId: '',
    references: '',
    internalDate: Date.now(),
  }
}
async function evidence(c: Content, answer = 'attention', act = 'attention', resolution = 'open_or_absent') {
  const fetchFn: typeof fetch = async (_input, init) => {
    const q = JSON.parse(String(init?.body)).questions
    return Response.json({
      model: 'jev-1.13.0',
      usage: { input_tokens: 1, output_tokens: 0 },
      answers: Object.fromEntries(
        Object.entries(q).map(([id, raw]) => {
          const keys = Object.keys((raw as { criteria: Record<string, string> }).criteria)
          const choice = id === 'notification_intent' ? answer : id === 'speech_act' ? act : resolution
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
  c.notificationIntent = await assessNotificationIntent(config, structuredViews(c.body, c.structure), fetchFn)
  return c
}
const item = { reason: 'semantic_faq_missing', decision_json: null }
it.each(['Can we check in at 13:00?', 'Please log out of Netflix for us.', 'The door will not open. Please help.'])(
  'admits positively established guest questions, action requests and unresolved problems: %s',
  async text => {
    expect(await confirmedGuestQuestion(item, await evidence(content(text)))).toBe(true)
  },
)
it.each([
  ['Thank you!', 'no_request', 'social_update', 'open_or_absent'],
  ['We arrived.', 'no_request', 'completion_update', 'open_or_absent'],
  ['Our train arrives at 13:00.', 'no_request', 'travel_update', 'open_or_absent'],
  ['Where is it? I found it.', 'no_request', 'self_resolved', 'resolved'],
  ['Maybe tomorrow.', 'uncertain', 'uncertain', 'uncertain'],
  ['Where is it? I found it.', 'attention', 'attention', 'resolved'],
])('rejects passive, ambiguous or resolved guest messages: %s', async (text, answer, act, resolution) => {
  expect(await confirmedGuestQuestion(item, await evidence(content(text), answer, act, resolution))).toBe(false)
})
it('requires current authenticated positive evidence even if an old draft or urgency is present', async () => {
  const c = content('Can we check in at 13:00?')
  expect(await confirmedGuestQuestion(item, c)).toBe(false)
  await evidence(c)
  expect(await confirmedGuestQuestion(item, { ...c, authenticated: false })).toBe(false)
  expect(await confirmedGuestQuestion({ ...item, reason: 'no_request_detected' }, c)).toBe(false)
  const changed = content('Thank you!')
  changed.notificationIntent = c.notificationIntent
  expect(await confirmedGuestQuestion(item, changed)).toBe(false)
  c.notificationIntent!.answer.confidence = 0.94
  expect(await confirmedGuestQuestion(item, c)).toBe(false)
})
it('requires closed guest send gates and the explicit alpha mode', () => {
  expect(referenceRepliesEnabled(config)).toBe(true)
  for (const extra of [
    { SEND_ENABLED: 'true' },
    { GMAIL_ACCESS_MODE: 'send' },
    { LINE_QUESTIONS_ONLY_ENABLED: 'false' },
    { BETA_ENABLED: 'false' },
    { KEY_ROTATION_ENABLED: 'true' },
  ])
    expect(referenceRepliesEnabled({ ...config, ...extra })).toBe(false)
})

it.each([
  ['退室しました。ありがとうございました。', '', true],
  ['我們離開了，謝謝您。', '出発しました。ありがとうございます。', true],
  ['We checked out. Thanks!', '', true],
  ['退室しました。食器を洗いました。ゴミは分別しました。\n写真を送信しました\nありがとうございました。', '', true],
  ['我們離開了，謝謝。餐具洗好了。\n写真を送信しました', '退室しました。食器を洗いました。', true],
  ['We checked out. Washed the dishes. Thanks.', '', true],
  ['離開。謝謝。', '', false],
  ['出発します。ありがとうございます。', '', false],
  ['退室しました。荷物を取りに戻れますか？', '', false],
  ['我們離開了，謝謝。', '退室しました。鍵を落としました。', false],
  ['退室しました。ありがとうございます。洗濯機の近くに物を落としました。', '', false],
  ['退室しました。食器を洗いました。\n写真を送信しました\n排水が詰まりました。', '', false],
  ['退室しました。食器を洗いました。\n写真を送信しましたが、割れたコップがあります。', '', false],
  ['我們離開了。餐具洗好了。', '退室しました。食器が割れました。', false],
  ['我們離開了。餐具洗好了。', '退室しました。ゴミは分別しました。', false],
])('keeps complete checkout updates and accompanying housekeeping clauses quiet: %s', (text, translation, expected) => {
  const c = content(text)
  const views = { ...structuredViews(c.body, c.structure), translationText: translation }
  expect(isPlainCheckoutReport(c, views)).toBe(expected)
  expect(isPlainCheckoutReport({ ...c, authenticated: false }, views)).toBe(false)
  expect(isPlainCheckoutReport(c, { ...views, automationReady: false })).toBe(false)
})

it('preserves a bilingual checkout handoff as a task and requires corroborating source evidence', () => {
  const c = content('我們離開了，謝謝。\n洗衣機裡有衣服。\n写真を送信しました\n我們已放在洗衣機上面了')
  const v = {
    ...structuredViews(c.body, c.structure),
    translationText: '退室しました。洗濯機の中に衣類がありました。\nとりあえず洗濯機の上に置いておきました。',
  }
  expect(isPlainCheckoutReport(c, v)).toBe(false)
  expect(checkoutLaundryReview(c, v)).toBe(true)
  expect(checkoutLaundryReview(c, { ...v, guestText: '我們離開了，謝謝。洗衣機弄好了。' })).toBe(false)
  expect(checkoutLaundryReview(c, { ...v, translationText: '退出しました。' })).toBe(false)
})

const BOUNDARY = ['message_boundary_ambiguous']
// 2026-10-30: an arrival message whose sender blocks could not be bounded was held back from LINE
// although the current judgment was sure the host had to act.
it.each([
  'We have arrived. Is it OK to check in now?',
  '到着しました。今チェックインしてもいいですか？',
  'Hi, we are here. Can we enter the room now? Thanks!',
])('admits a sure current need even when only the message boundary is uncertain: %s', async text => {
  const c = await evidence(content(text, BOUNDARY))
  expect(structuredViews(c.body, c.structure).automationReady).toBe(false)
  expect(onlyBoundaryAmbiguity(c.structure)).toBe(true)
  expect(await confirmedGuestQuestion(item, c)).toBe(true)
})
it.each([
  ['Thank you!', 'no_request', 'social_update', 'open_or_absent'],
  ['Maybe later.', 'uncertain', 'uncertain', 'uncertain'],
  ['Where is it? I found it.', 'attention', 'attention', 'resolved'],
])('keeps passive, ambiguous or resolved messages silent with an uncertain boundary: %s', async (text, a, act, r) => {
  expect(await confirmedGuestQuestion(item, await evidence(content(text, BOUNDARY), a, act, r))).toBe(false)
})
it('never lets an uncertain boundary relax the evidence, authentication or any other warning', async () => {
  const c = await evidence(content('We have arrived. Is it OK to check in now?', BOUNDARY))
  expect(await confirmedGuestQuestion(item, { ...c, authenticated: false })).toBe(false)
  expect(await confirmedGuestQuestion({ ...item, reason: 'no_request_detected' }, c)).toBe(false)
  c.notificationIntent!.answer.confidence = 0.94
  expect(await confirmedGuestQuestion(item, c)).toBe(false)
  const other = await evidence(content('We have arrived. Is it OK to check in now?', [...BOUNDARY, 'other_warning']))
  expect(onlyBoundaryAmbiguity(other.structure)).toBe(false)
  expect(await confirmedGuestQuestion(item, other)).toBe(false)
  expect(onlyBoundaryAmbiguity(content('Hello').structure)).toBe(false)
  expect(onlyBoundaryAmbiguity(undefined)).toBe(false)
})
it('never builds a reference reply on an uncertain message boundary', () => {
  const ready = {
    ...content('Can we check in at 13:00?'),
    airbnbThreadUrl: 'https://www.airbnb.example/hosting/thread/1',
    listingId: '1',
  }
  const row = { status: 'review', expires_at: Date.now() + 60_000, urgent: 0, reason: 'semantic_faq_missing' } as Inbox
  expect(canPrepareReference(config, row, ready, true, true)).toBe(true)
  const ambiguous = { ...ready, ...content('Can we check in at 13:00?', BOUNDARY) }
  expect(canPrepareReference(config, row, ambiguous, true, true)).toBe(false)
})

// Judgments with a chosen top probability. Confidence follows the provider's statistic (n*p-1)/(n-1).
type Spec = Record<'notification_intent' | 'speech_act' | 'guest_resolution', [string, number]>
const scripted = (spec: Spec): typeof fetch =>
  (async (_input, init) => {
    const q = JSON.parse(String(init?.body)).questions as Record<string, { criteria: Record<string, string> }>
    return Response.json({
      model: 'jev-1.13.0',
      usage: { input_tokens: 1, output_tokens: 0 },
      answers: Object.fromEntries(
        Object.entries(q).map(([id, raw]) => {
          const keys = Object.keys(raw.criteria),
            [choice, p] = spec[id as keyof Spec],
            n = keys.length,
            rest = Math.round(((1 - p) / (n - 1)) * 100) / 100
          return [
            id,
            {
              type: 'choice',
              choice,
              confidence: Math.round(((n * p - 1) / (n - 1)) * 100) / 100,
              probabilities: Object.fromEntries(keys.map(k => [k, k === choice ? p : rest])),
            },
          ]
        }),
      ),
    })
  }) as typeof fetch
const FIRST_LOOK: Spec = {
  notification_intent: ['attention', 0.9],
  speech_act: ['social_update', 0.6],
  guest_resolution: ['open_or_absent', 0.97],
}
const WITH_HOST: Spec = {
  notification_intent: ['attention', 0.99],
  speech_act: ['attention', 0.9],
  guest_resolution: ['open_or_absent', 0.97],
}
const OFFER = 'Hi Synthetic Guest! I can arrange a baby cot at no charge. Would you like one?'
async function reply(text: string, first: Spec, second?: Spec) {
  const c = content(text)
  const v = structuredViews(c.body, c.structure)
  c.notificationIntent = await assessNotificationIntent(config, v, scripted(first))
  if (second)
    c.notificationIntentInContext = await assessNotificationIntentInContext(config, v, OFFER, scripted(second))
  return { c, v }
}
// 2026-10-30: "yes, I would like to borrow it" alone read as thanks, so the host never saw an alert.
it('admits a short reply the first look could not confirm once the host message it answers is read', async () => {
  const { c, v } = await reply('はい、ぜひお願いします。', FIRST_LOOK, WITH_HOST)
  expect(await needsHostContext(c.notificationIntent!, v)).toBe(true)
  expect(await guestQuestionBasis(item, c)).toBe('host_context')
  expect(await confirmedGuestQuestion(item, c)).toBe(true)
  expect(gateInHostContext(c.notificationIntentInContext!)).toBe(true)
})
it('prefers the message alone when the first look is already sure', async () => {
  const sureFirst: Spec = { ...WITH_HOST, notification_intent: ['attention', 1], speech_act: ['attention', 0.99] }
  const { c, v } = await reply('Can we check in at 13:00?', sureFirst, WITH_HOST)
  expect(await needsHostContext(c.notificationIntent!, v)).toBe(false)
  expect(await guestQuestionBasis(item, c)).toBe('intent')
})
it.each([
  [
    'a sure standalone acknowledgment can still accept an offer in context',
    {
      notification_intent: ['no_request', 1],
      speech_act: ['social_update', 1],
      guest_resolution: ['open_or_absent', 0.97],
    } as Spec,
  ],
])('allows a bounded context check when %s', async (_name, spec) => {
  const { c, v } = await reply('Thank you!', spec)
  expect(await needsHostContext(c.notificationIntent!, v)).toBe(true)
})
it('asks for host context only for a short reply', async () => {
  const long = 'はい、ぜひお願いします。' + 'とても楽しみにしています。'.repeat(20)
  const { c, v } = await reply(long, FIRST_LOOK)
  expect(v.guestText.length).toBeGreaterThan(200)
  expect(await needsHostContext(c.notificationIntent!, v)).toBe(false)
})
it.each([
  ['an answer that is not sure', { ...WITH_HOST, notification_intent: ['attention', 0.9] } as Spec],
  ['a sure thanks or acknowledgment', { ...WITH_HOST, speech_act: ['social_update', 0.97] } as Spec],
  ['a sure resolution', { ...WITH_HOST, guest_resolution: ['resolved', 0.97] } as Spec],
  ['a dismissal', { ...WITH_HOST, notification_intent: ['no_request', 0.98] } as Spec],
])('keeps the operator path with host context but %s', async (_name, second) => {
  const { c } = await reply('はい、ぜひお願いします。', FIRST_LOOK, second)
  expect(await guestQuestionBasis(item, c)).toBeNull()
})
it('ignores a contextual judgment for another message or an altered host context', async () => {
  const { c } = await reply('はい、ぜひお願いします。', FIRST_LOOK, WITH_HOST)
  const other = content('いいえ、結構です。')
  other.notificationIntentInContext = c.notificationIntentInContext
  other.notificationIntent = c.notificationIntent
  expect(await guestQuestionBasis(item, other)).toBeNull()
  const altered = structuredClone(c)
  altered.notificationIntentInContext!.hostContext.sha256 = 'A'.repeat(43)
  expect(await guestQuestionBasis(item, altered)).toBeNull()
  expect(await guestQuestionBasis({ ...item, reason: 'no_request_detected' }, c)).toBeNull()
  expect(await guestQuestionBasis(item, { ...c, authenticated: false })).toBeNull()
})
it('never builds a reference reply on a judgment that needed the host message', async () => {
  const { c } = await reply('はい、ぜひお願いします。', FIRST_LOOK, WITH_HOST)
  const ready = { ...c, airbnbThreadUrl: 'https://www.airbnb.com/hosting/thread/1', listingId: '1' }
  const row = { status: 'review', expires_at: Date.now() + 60_000, urgent: 0, reason: 'semantic_faq_unclear' } as Inbox
  const basis = await guestQuestionBasis(item, ready)
  expect(basis).toBe('host_context')
  expect(canPrepareReference(config, row, ready, true, basis === 'intent')).toBe(false)
})
