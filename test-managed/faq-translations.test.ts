import { describe, it, expect } from 'vitest'
import { FAQ_TRANSLATIONS } from '../src/managed/faq-translations.data'
import { renderFaqLanguage, guestReplyLanguage } from '../src/managed/faq-translations'
import { FaqSchema, type Faq } from '../src/managed/types'
import { faqStarters } from '../src/managed/faq-starters'
const faq = (template: string): Faq => ({
  id: 'example_en',
  language: 'en',
  category: 'amenities',
  patterns: ['Example question'],
  template,
  autoSendOk: false,
})
const markers = (s: string) => s.match(/\[[a-z][a-z0-9_]*\]/g)?.sort() ?? []
describe('reviewed, source-bound multilingual FAQ text', () => {
  it('renders custom approved translations only with the exact source and confirmed fields', () => {
    const f = FaqSchema.parse({
      ...faq('The dryer is on floor {{floor}}.'),
      reviewedTranslations: {
        sourceTemplate: 'The dryer is on floor {{floor}}.',
        texts: { ko: '건조기는 {{floor}}층에 있습니다.' },
      },
    })
    expect(renderFaqLanguage(f, { floor: '2' }, 'ko')).toBe('건조기는 2층에 있습니다.')
    expect(renderFaqLanguage(f, {}, 'ko')).toBeNull()
    expect(renderFaqLanguage({ ...f, template: 'The washer is on floor {{floor}}.' }, { floor: '2' }, 'ko')).toBeNull()
    expect(
      FaqSchema.safeParse({
        ...f,
        reviewedTranslations: { ...f.reviewedTranslations, texts: { ko: '건조기는 5층에 있습니다.' } },
      }).success,
    ).toBe(false)
  })
  it('offers unpublished multilingual starters without inventing property values', () => {
    const starters = faqStarters()
    expect(starters).toHaveLength(6)
    const facts = {
      wifi_ssid: 'TEST_NETWORK',
      wifi_password: 'TEST_PASSWORD',
      checkin_time: '16:00',
      checkout_time: '11:00',
    }
    for (const f of starters) {
      expect(FaqSchema.safeParse(f).success).toBe(true)
      expect(f.autoSendOk).toBe(false)
      if (f.language === 'en')
        for (const lang of ['zh-Hans', 'zh-Hant', 'ko'] as const) {
          expect(renderFaqLanguage(f, {}, lang)).toBeNull()
          expect(renderFaqLanguage(f, facts, lang)).toBeTruthy()
        }
    }
  })
  it.each(FAQ_TRANSLATIONS)('preserves opaque fields and facts when rendering $id', entry => {
    const facts = Object.fromEntries(
      markers(entry.english).map(m => [
        m.slice(1, -1),
        m.includes('nearby_guides') ? 'https://example.test/opaque-guide' : 'opaque-' + m.slice(1, -1),
      ]),
    )
    const template = entry.english.replace(/\[([a-z][a-z0-9_]*)\]/g, '{{$1}}')
    for (const language of ['zh-Hans', 'zh-Hant', 'ko'] as const) {
      expect(markers(entry.translations[language])).toEqual(markers(entry.english))
      const translated = renderFaqLanguage(faq(template), facts, language)
      expect(translated).toBe(
        entry.translations[language].replace(/\[([a-z][a-z0-9_]*)\]/g, (_m, key: string) => facts[key]),
      )
    }
  })
  it('refuses a changed fact, missing fact, novel source or different source language', () => {
    const source = faq('Bed configuration: {{beds_en}}.')
    expect(renderFaqLanguage(source, { beds_en: 'Three double beds and one single bed' }, 'ko')).toBeTruthy()
    expect(renderFaqLanguage(source, { beds_en: 'Four double beds' }, 'ko')).toBeNull()
    expect(renderFaqLanguage(source, {}, 'ko')).toBeNull()
    expect(renderFaqLanguage(faq('A previously unreviewed property fact.'), {}, 'ko')).toBeNull()
    expect(
      renderFaqLanguage({ ...source, language: 'ja' }, { beds_en: 'Three double beds and one single bed' }, 'ko'),
    ).toBeNull()
  })
  it.each([
    ['我们可以寄存行李吗？', 'zh-Hans'],
    ['垃圾要怎麼分類？', 'zh-Hant'],
    ['무선 인터넷은 어떻게 연결하나요?', 'ko'],
    ['チェックインは何時ですか？', 'ja'],
    ['Where can we leave our bags?', 'en'],
  ])('uses the visible question language for %s', (text, language) => expect(guestReplyLanguage(text)).toBe(language))
  it('keeps a conditional rubbish instruction conditional and distinguishes luggage from early entry', () => {
    for (const language of ['zh-Hans', 'zh-Hant', 'ko'] as const) {
      expect(
        renderFaqLanguage(
          faq(
            'If the indoor bins are full, place the rubbish in the collection box behind the building. A collection contractor collects it.',
          ),
          {},
          language,
        ),
      ).toMatch(language === 'ko' ? /가득 찬 경우/ : /如果/)
      const luggage = FAQ_TRANSLATIONS.find(e => e.id === 'T10')!.translations[language]
      expect(luggage).toMatch(/11:30|11시 30분/)
      expect(luggage).toMatch(language === 'ko' ? /허용하는 것은 아닙니다/ : /不代表/)
    }
  })
})
