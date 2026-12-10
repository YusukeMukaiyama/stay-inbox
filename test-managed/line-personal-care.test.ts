import { expect, it } from 'vitest'
import { scopedPersonalCareReply } from '../src/managed/line-personal-care'
import { notificationCard } from '../src/managed/line-presentation'

const en =
  'Disposable toothbrushes are provided for the number of guests staying. We provide one face towel and one bath towel per guest, and slippers are available. Shower caps are not provided.'
const ja =
  '使い捨て歯ブラシは宿泊人数分をご用意します。フェイスタオルとバスタオルは、お一人につき各1枚をご用意します。スリッパも備えています。シャワーキャップはご用意していません。'
const language = {
  original: 'Hi! Do you provide towels? Thank you.',
  japanese: false,
  guestJa: 'こんにちは。タオルは用意されていますか？',
  replyJa: ja,
  draftLanguage: 'en' as const,
  guestLanguage: 'en' as const,
}

it('displays and copies the same scoped answer, retaining both towel types and the per-guest allowance', () => {
  const scoped = scopedPersonalCareReply(en, language, 'personal_care_en')!
  expect(scoped).not.toBeNull()
  expect(scoped.draft).toBe('We provide one face towel and one bath towel per guest.')
  expect(scoped.language.replyJa).toBe('フェイスタオルとバスタオルは、お一人につき各1枚をご用意します。')
  const card = notificationCard({
    ...scoped,
    inboxId: '66666666-6666-4666-8666-666666666666',
    origin: 'https://app.example.test',
    propertyName: 'Test Property',
    reason: 'draft_only',
    receivedAt: 0,
    urgent: false,
    draftAllowed: true,
    ready: true,
  })
  expect(JSON.stringify(card)).not.toMatch(/toothbrush|歯ブラシ|slippers|スリッパ/)
  const button = card.contents.footer.contents.find(n => n.type === 'button')
  expect(button).toMatchObject({ action: { type: 'clipboard', clipboardText: scoped.draft } })
})

it('keeps all requested supplies in a bilingual availability question', () => {
  const scoped = scopedPersonalCareReply(
    en,
    {
      ...language,
      original: 'Hello, do you provide slippers & bath towels? Thank you.',
      guestJa: 'こんにちは。スリッパとバスタオルは用意されていますか？',
    },
    'personal_care_en',
  )
  expect(scoped?.draft).toBe('We provide one face towel and one bath towel per guest. Slippers are available.')
  expect(scoped?.language.replyJa).toBe(
    'フェイスタオルとバスタオルは、お一人につき各1枚をご用意します。スリッパも備えています。',
  )
})

it.each([
  ['Do you provide towels and robes?', language.guestJa, en],
  ['Do you provide towels? Also, can we check in early?', language.guestJa, en],
  ['Can we have extra towels?', language.guestJa, en],
  ['Do you provide towels in the room?', language.guestJa, en],
  ['Do you provide towels?', '歯ブラシはありますか？', en],
  ['Do you provide towels?', language.guestJa, en + ' Different limits apply on long stays.'],
])(
  'preserves the full approved answer if the request or any qualifier is outside the verified inventory format',
  (original, guestJa, draft) => {
    expect(scopedPersonalCareReply(draft, { ...language, original, guestJa }, 'personal_care_en')).toBeNull()
  },
)
