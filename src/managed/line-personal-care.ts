import type { LineLanguageView } from './line-language'

const ITEMS = {
  towels:
    'towels?|(?:face|bath|hand) (?:(?:and|&) (?:face|bath|hand) )?towels?|' +
    '(?:(?:フェイス|バス|ハンド)(?:タオルと(?:フェイス|バス|ハンド))?)?タオル',
  toothbrushes: '(?:disposable )?toothbrush(?:es)?|(?:使い捨て)?歯ブラシ',
  slippers: 'slippers?|スリッパ',
  showerCaps: 'shower caps?|シャワーキャップ',
} as const
type Item = keyof typeof ITEMS

// Restrict projection to this approved inventory layout. The reply can be as
// independently scoped as its sources; a changed policy or additional qualifier
// must be carried through as part of the complete approved answer.
const teethEn = 'Disposable toothbrushes are provided for the number of guests staying.'
const towelsEn = 'We provide one face towel and one bath towel per guest'
const slippersEn = 'Slippers are available.'
const capsEn = 'Shower caps are not provided.'
const en = {
  full: teethEn + ' ' + towelsEn + ', and slippers are available. ' + capsEn,
  parts: { toothbrushes: teethEn, towels: towelsEn + '.', slippers: slippersEn, showerCaps: capsEn },
}
const ja = {
  parts: {
    toothbrushes: '使い捨て歯ブラシは宿泊人数分をご用意します。',
    towels: 'フェイスタオルとバスタオルは、お一人につき各1枚をご用意します。',
    slippers: 'スリッパも備えています。',
    showerCaps: 'シャワーキャップはご用意していません。',
  },
}
const fullJa = Object.values(ja.parts).join('')
const normalize = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim()
function requestedItems(text: string): Item[] {
  const request = normalize(text)
    .replace(/^(?:hi|hello|good (?:morning|afternoon|evening)|こんにちは|お世話になっております)[!,.。！、\s]+/iu, '')
    .replace(
      /[?.!。]\s*(?:thank(?:s| you)(?: very much)?|ありがとう(?:ございます)?|よろしくお願いします)[.!。\s]*$/iu,
      '?',
    )
    .replace(/^(?:also[\s,]+)/iu, '')
  const indirect = /^(?:i would like|(?:i )?(?:just )?want(?:ed)?) to (?:check|ask) (?:if|whether) (.+)$/iu.exec(
    request,
  )
  const question = indirect ? indirect[1].replace(/^you (?:provide|have|supply|offer) /iu, 'do you provide ') : request
  const nounPhrase =
    /^(?:do you (?:provide|have|supply|offer)|are there|is there) (.+?)(?: for (?:guests|us|each guest))?[?。.]?$/iu.exec(
      question,
    )?.[1] ??
    /^(?:are|is) (.+) (?:provided|available|included)[?。.]?$/iu.exec(question)?.[1] ??
    /^(.+?)(?:の(?:用意|ご用意|備え付け))?(?:は|の)?(?:ありますか|ございますか|用意(?:されてい|してい)ますか|含まれていますか|をご用意いただけますか)[?。.]?$/u.exec(
      question,
    )?.[1]
  if (!nounPhrase) return []
  const keys = Object.keys(ITEMS) as Item[]
  const match = (noun: string) =>
    keys.find(key => new RegExp('^(?:(?:a|any|some) )?(?:' + ITEMS[key] + ')$', 'iu').test(noun))
  const single = match(nounPhrase)
  if (single) return [single]
  const members = nounPhrase.split(/ (?:and|&) |と|、|・/iu).map(match)
  return members.every(Boolean) ? keys.filter(key => members.includes(key)) : []
}
function project(text: string, items: readonly Item[]) {
  const value = normalize(text)
  if (value === normalize(en.full)) return items.map(item => en.parts[item]).join(' ')
  if (value === normalize(fullJa)) return items.map(item => ja.parts[item]).join('')
  return null
}

// The original and, when supplied, its translation must ask about the same
// items. Every displayed language must retain the approved quantity and
// exceptions. The caller has already verified the draft against its FAQ version.
export function scopedPersonalCareReply(
  draft: string,
  language: LineLanguageView | null,
  faqId: string,
): { draft: string; language: LineLanguageView } | null {
  if (!language || !/^personal_care_(?:en|ja)$/u.test(faqId)) return null
  const items = requestedItems(language.original)
  if (!items.length || (language.guestJa && requestedItems(language.guestJa).join() !== items.join())) return null
  const scoped = project(draft, items)
  if (!scoped) return null
  const replyJa = language.replyJa ? project(language.replyJa, items) : ''
  const translated = language.replyTranslation ? project(language.replyTranslation.text, items) : null
  if ((language.replyJa && !replyJa) || (language.replyTranslation && !translated)) return null
  return {
    draft: scoped,
    language: {
      ...language,
      replyJa: replyJa ?? '',
      replyTranslation:
        language.replyTranslation && translated ? { ...language.replyTranslation, text: translated } : null,
    },
  }
}
