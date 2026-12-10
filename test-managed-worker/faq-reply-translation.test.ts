import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, seedInbox, ids, cfg } from './fixtures'
import { prepareReplyTranslation, shownReplyTranslation } from '../src/managed/faq-reply-translation'
import { lineLanguageView } from '../src/managed/line-language'
import { notificationCard, cardTexts } from '../src/managed/line-presentation'
import { structureNotification } from '../src/managed/notification-structure'
import type { Content, Faq, ManagedEnv } from '../src/managed/types'

// Fictional guests, facts and replies only. The model is a local mock; nothing leaves the test.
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
const faq = (id: string, template: string): Faq => ({
  id,
  language: 'ja',
  category: 'amenities',
  patterns: ['エレベーター'],
  template,
  autoSendOk: false,
})
async function content(
  draft: string,
  faqIds: string[],
  resolution: Partial<NonNullable<Content['faqResolution']>> = {},
  original = '請問有電梯嗎？',
) {
  const raw = lines(original)
  const c = await seedInbox('draft_only', crypto.randomUUID(), crypto.randomUUID(), Date.now(), {
    body: raw.join('\n'),
    structure: structureNotification(raw),
    draft,
    preparedDraft: draft,
    draftSource: 'template',
    replySupport: {
      version: 'reply-evidence-v1',
      propertyId: ids.property,
      configRevision: 1,
      factsRevision: 1,
      faqRevision: 1,
      faqIds,
    },
    faqResolution: {
      version: 'managed-semantic-faq-v1',
      kind: 'faq',
      guestLanguage: 'other',
      replyLanguage: 'zh-Hant',
      draftLanguage: 'ja',
      languageConfirmed: true,
      pendingParts: [],
      ...resolution,
    },
  })
  return c
}
// translate returns its parts, backtranslate returns what reads back. Both record their payloads.
function model(translate: (parts: string[]) => string[], back: (parts: string[]) => string[]) {
  const payloads: { stage: string; payload: unknown }[] = []
  const run = vi.fn(async (_name: string, input: unknown) => {
    const p = input as { response_format: { json_schema: { name: string } }; messages: { content: string }[] }
    const stage = p.response_format.json_schema.name,
      payload = JSON.parse(p.messages[1].content) as { partsJa?: string[]; partsNative?: string[] }
    payloads.push({ stage, payload })
    const out =
      stage === 'faq_reply_translate'
        ? { partsNative: translate(payload.partsJa!) }
        : { partsJa: back(payload.partsNative!) }
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(out) } }] }
  })
  return { run, payloads, env: { ...cfg, AI: { run } } as unknown as ManagedEnv }
}
const card = async (c: Content) =>
  notificationCard({
    origin: cfg.APP_ORIGIN,
    inboxId: ids.item,
    propertyName: 'Synthetic',
    receivedAt: 1000,
    reason: 'draft_only',
    urgent: false,
    draft: c.draft,
    draftAllowed: true,
    ready: true,
    language: await lineLanguageView(c),
  })
const clipboard = (k: Awaited<ReturnType<typeof card>>) =>
  JSON.stringify(k).match(/"clipboardText":"((?:[^"\\]|\\.)*)"/)?.[1]

it('shows the approved Japanese reply and a translation that read back the same, and copies the translation', async () => {
  const lift = faq('elevator_ja', 'エレベーターはありません。階段をご利用ください。')
  const c = await content(lift.template, [lift.id])
  const m = model(
    () => ['沒有電梯，請使用樓梯。'],
    () => ['エレベーターはありません。階段をご利用ください。'],
  )
  c.replyTranslation = await prepareReplyTranslation(m.env, ids.tenant, c, [lift], {})
  expect(c.replyTranslation).toMatchObject({
    status: 'ready',
    language: 'zh-Hant',
    text: '沒有電梯，請使用樓梯。',
    calls: 2,
  })
  expect(m.payloads.map(p => p.stage)).toEqual(['faq_reply_translate', 'faq_reply_backtranslate'])
  const k = await card(c),
    text = cardTexts(k.contents.body).join('\n')
  expect(text).toContain('返信案・日本語')
  expect(text).toContain('返信案・中国語（繁体字）')
  expect(text.indexOf(lift.template)).toBeLessThan(text.indexOf('沒有電梯，請使用樓梯。'))
  expect(text).toContain('訳し戻し')
  expect(JSON.stringify(k)).toContain('ゲスト向け返信をコピー')
  expect(clipboard(k)).toBe('沒有電梯，請使用樓梯。')
  // The approved reply is unchanged; an edited reply no longer shows the old translation.
  expect(c.draft).toBe(lift.template)
  c.draft = 'エレベーターはありません。'
  expect(await shownReplyTranslation(c)).toBeNull()
})

it('keeps Japanese as a reference with an explicit next action when a translation changes the time', async () => {
  const entry = faq('entry_ja', '入室は16時以降です。')
  const c = await content(entry.template, [entry.id])
  const m = model(
    () => ['15點以後可以入住。'],
    () => ['入室は15時以降です。'],
  )
  c.replyTranslation = await prepareReplyTranslation(m.env, ids.tenant, c, [entry], {})
  expect(c.replyTranslation).toMatchObject({ status: 'failed', reason: 'read_back_differs', text: '' })
  const k = await card(c),
    text = cardTexts(k.contents.body).join('\n')
  expect(text).toContain(entry.template)
  expect(text).not.toContain('15點')
  expect(text).toContain('中国語（繁体字）の返信は準備できていません')
  expect(JSON.stringify(k)).toContain('返信の言語と文面を確認')
  expect(clipboard(k)).toBeUndefined()
})

// 2026-11-20, real model: the read-back split a two-sentence reply into two items, and a correct translation was lost.
it('reads back a reply split into sentences, and refuses a read-back left in the guest language', async () => {
  const lift = faq('elevator_ja', 'エレベーターはありません。階段をご利用ください。')
  const c = await content(lift.template, [lift.id])
  const split = model(
    () => ['沒有電梯。請使用樓梯。'],
    () => ['エレベーターはありません。', '階段をご利用ください。'],
  )
  expect(await prepareReplyTranslation(split.env, ids.tenant, c, [lift], {})).toMatchObject({
    status: 'ready',
    text: '沒有電梯。請使用樓梯。',
  })
  const untranslated = model(
    () => ['沒有電梯。請使用樓梯。'],
    parts => parts,
  )
  expect(await prepareReplyTranslation(untranslated.env, ids.tenant, c, [lift], {})).toMatchObject({
    status: 'failed',
    reason: 'invalid_output',
  })
  // A split read-back that changes a time is still caught over the whole reply.
  const entry = faq('entry_ja', '入室は16時以降です。荷物は11時30分から置けます。')
  const timed = await content(entry.template, [entry.id])
  const changed = model(
    () => ['16點以後可以入住。11點30分起可以寄放行李。'],
    () => ['入室は16時以降です。', '荷物は11時から置けます。'],
  )
  expect(await prepareReplyTranslation(changed.env, ids.tenant, timed, [entry], {})).toMatchObject({
    status: 'failed',
    reason: 'read_back_differs',
  })
})

it('keeps separate FAQ answers separate when comparing translated facts', async () => {
  const entry = faq('entry_ja', '入室は16時以降です。')
  const bags = faq('bags_ja', '荷物は11時以降に置けます。')
  const c = await content([entry.template, bags.template].join('\n\n'), [entry.id, bags.id])
  const swapped = model(
    () => ['11點以後可以入住。', '16點以後可以寄放行李。'],
    () => ['入室は11時以降です。', '荷物は16時以降に置けます。'],
  )
  expect(await prepareReplyTranslation(swapped.env, ids.tenant, c, [entry, bags], {})).toMatchObject({
    status: 'failed',
    reason: 'read_back_differs',
  })
  const split = model(
    () => ['16點以後可以入住。', '11點以後可以寄放行李。'],
    () => ['入室は16時以降です。', '荷物は', '11時以降に置けます。'],
  )
  expect(await prepareReplyTranslation(split.env, ids.tenant, c, [entry, bags], {})).toMatchObject({
    status: 'failed',
    reason: 'invalid_output',
  })
  const correct = model(
    () => ['16點以後可以入住。', '11點以後可以寄放行李。'],
    () => [entry.template, bags.template],
  )
  expect(await prepareReplyTranslation(correct.env, ids.tenant, c, [entry, bags], {})).toMatchObject({
    status: 'ready',
  })
})

it('never sends a private value to the model and restores it locally', async () => {
  const wifi = faq('wifi_ja', 'Wi-Fiのパスワードは{{wifi_password}}です。')
  const facts = { wifi_password: 'synthetic-secret-42' }
  const c = await content('Wi-Fiのパスワードはsynthetic-secret-42です。', [wifi.id])
  const m = model(
    parts => parts.map(p => p.replace('Wi-Fiのパスワードは', 'Wi-Fi密碼是').replace('です。', '。')),
    parts => parts.map(p => p.replace('Wi-Fi密碼是', 'Wi-Fiのパスワードは').replace('。', 'です。')),
  )
  c.replyTranslation = await prepareReplyTranslation(m.env, ids.tenant, c, [wifi], facts)
  expect(JSON.stringify(m.payloads)).not.toContain('synthetic-secret-42')
  expect(JSON.stringify(m.payloads[0].payload)).toContain('[wifi_password]')
  expect(c.replyTranslation).toMatchObject({ status: 'ready', text: 'Wi-Fi密碼是synthetic-secret-42。' })
  // A translation that drops the marker is never shown.
  const dropped = model(
    () => ['請查看Wi-Fi密碼。'],
    parts => parts,
  )
  expect(await prepareReplyTranslation(dropped.env, ids.tenant, c, [wifi], facts)).toMatchObject({
    status: 'failed',
    reason: 'invalid_output',
  })
})

it('prepares nothing when the guest language is not confirmed or the reply is not Japanese', async () => {
  const lift = faq('elevator_ja', 'エレベーターはありません。階段をご利用ください。')
  const m = model(
    parts => parts,
    parts => parts,
  )
  const unconfirmed = await content(
    lift.template,
    [lift.id],
    { replyLanguage: 'ja', languageConfirmed: false },
    'Y a-t-il un ascenseur ?',
  )
  expect(await prepareReplyTranslation(m.env, ids.tenant, unconfirmed, [lift], {})).toBeUndefined()
  const english = await content('There is no elevator.', [lift.id], { replyLanguage: 'en', draftLanguage: 'en' })
  expect(await prepareReplyTranslation(m.env, ids.tenant, english, [lift], {})).toBeUndefined()
  expect(m.run).not.toHaveBeenCalled()
  // Japanese only, with the reason the guest language is missing.
  const text = cardTexts((await card(unconfirmed)).contents.body).join('\n')
  expect(text).toContain(lift.template)
  expect(text).toContain('Airbnbでゲストの言語を確認')
  expect(clipboard(await card(unconfirmed))).toBeUndefined()
})

it('shows the approved Japanese pair beside an English reply without a model translation', async () => {
  const c = await content(
    'There is no elevator. Please use the stairs.',
    ['elevator_en'],
    {
      replyLanguage: 'en',
      draftLanguage: 'en',
      guestLanguage: 'en',
    },
    'Is there an elevator?',
  )
  c.draftJa = 'エレベーターはありません。階段をご利用ください。'
  const view = await lineLanguageView(c)
  expect(view).toMatchObject({ replyJa: c.draftJa, draftLanguage: 'en' })
  const text = cardTexts((await card(c)).contents.body).join('\n')
  expect(text).toContain('返信案・日本語')
  expect(text).toContain('返信案・英語')
  expect(clipboard(await card(c))).toBe(c.draft)
})
