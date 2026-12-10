import { FAQ_TRANSLATIONS } from './faq-translations.data'
import { answerForModel, originalLanguage } from './draft-judgment'
import { renderApproved } from './safety'
import type { Faq, Facts } from './types'

export const FAQ_TRANSLATION_VERSION = 'managed-faq-translations-v2' as const
export type ReplyLanguage = 'en' | 'ja' | 'zh-Hans' | 'zh-Hant' | 'ko'
export function guestReplyLanguage(text: string): ReplyLanguage | null {
  const original = originalLanguage(text)
  if (original !== 'other') return original
  if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/u.test(text)) return 'ko'
  if (!/[\u3400-\u9fff]/u.test(text)) return null
  // Shared Chinese characters work in either script. Prefer the script visibly
  // used in the question; do not infer language from a quoted address alone.
  // Characters written only in Traditional Chinese. Extended 2026-11-20 after 「Wi-Fi密碼是多少？」 read as Simplified.
  return /[體國會說這個時來請問嗎與為後裡麼樣點還謝歡覺讓車樓層號開門關鍵準備帶幫較當該應過從將擇實對無電視網絡線帳戶場臺灣車輛們碼機氣間錢費張寵遠離動價東長聽寫邊頭髮題飲廳鐘鑰寢廁]/u.test(
    text,
  )
    ? 'zh-Hant'
    : 'zh-Hans'
}
// The language a guest wrote in decides only how a reply is shown, never whether one is prepared (2026-11-19:
// Traditional Chinese questions stopped at a model language check and were never answered). Kana, hangul and
// Chinese characters name their language by themselves. Latin script is only presumed English, because French or
// German is Latin too, so a beta judgment confirms it. Any other script, or none, is unknown: the reply is Japanese.
export type LanguageBasis = 'script' | 'latin' | 'unknown'
export function guestLanguage(text: string): { language: ReplyLanguage; basis: LanguageBasis } {
  const language = guestReplyLanguage(text)
  if (!language) return { language: 'ja', basis: 'unknown' }
  return { language, basis: language === 'en' ? 'latin' : 'script' }
}
// What to answer is decided against the FAQ closest to what the guest wrote. Japanese and English guests keep their
// own FAQ. Every other language is matched against the Japanese FAQ, the host's own wording, which Airbnb's Japanese
// translation of the message reads against; an English FAQ is the fallback for a property without Japanese ones.
export function catalogLanguages(text: string): ('ja' | 'en')[] {
  const { language, basis } = guestLanguage(text)
  return basis === 'latin' ? ['en'] : basis === 'script' && language === 'ja' ? ['ja'] : ['ja', 'en']
}
// The same FAQ in another language. FAQs are kept as pairs named <topic>_ja and <topic>_en.
export function pairedFaq(faq: Faq, faqs: readonly Faq[], language: 'ja' | 'en'): Faq | null {
  if (faq.language === language) return faq
  const m = /^(.+)_(ja|en)$/.exec(faq.id)
  if (!m || m[2] !== faq.language) return null
  return faqs.find(f => f.id === m[1] + '_' + language && f.language === language) ?? null
}
export const LANGUAGE_NAMES: Record<ReplyLanguage, string> = {
  ja: '日本語',
  en: '英語',
  'zh-Hans': '中国語（簡体字）',
  'zh-Hant': '中国語（繁体字）',
  ko: '韓国語',
}
const translations = new Map<string, (typeof FAQ_TRANSLATIONS)[number]>(
  FAQ_TRANSLATIONS.map(entry => [entry.english, entry]),
)
const markers = (s: string) =>
  s
    .match(/\[[a-z][a-z0-9_]*\]/g)
    ?.sort()
    .join('|') ?? ''
// Only reviewed translations of the exact current approved answer are usable.
// A changed public fact or template requires a new translation; private values
// remain opaque and are inserted by code, never translated or sent to a model.
export function renderFaqLanguage(faq: Faq, facts: Facts, language: ReplyLanguage): string | null {
  if (language === 'en' || language === 'ja')
    return faq.language === language ? renderApproved(faq.template, facts) : null
  if (faq.language !== 'en' || renderApproved(faq.template, facts) === null) return null
  const reviewed = faq.reviewedTranslations
  if (reviewed && reviewed.sourceTemplate === faq.template) {
    const text = reviewed.texts[language]
    const placeholders = (s: string) => (s.match(/\{\{[a-z][a-z0-9_]*\}\}/g) ?? []).sort().join('|')
    if (text && placeholders(text) === placeholders(faq.template)) return renderApproved(text, facts)
  }
  const source = answerForModel(faq.template, facts),
    translated = translations.get(source)?.translations[language]
  if (!translated || markers(source) !== markers(translated)) return null
  let missing = false
  const result = translated.replace(/\[([a-z][a-z0-9_]*)\]/g, (_token, key: string) => {
    if (!Object.hasOwn(facts, key) || !facts[key].trim()) {
      missing = true
      return ''
    }
    return facts[key]
  })
  return missing || !result.trim() ? null : result
}
