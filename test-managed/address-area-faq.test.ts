import { expect, it } from 'vitest'
import { addressAreaFaqs } from '../src/managed/address-area-faq'
import { draftCandidates } from '../src/managed/draft-retrieval'
import { answerForModel } from '../src/managed/draft-judgment'
import type { Facts } from '../src/managed/types'

it('makes only the confirmed prefecture searchable without exposing a street address', () => {
  const facts = { address_ja: '〒000-0000 大阪府大阪市架空区非公開町1-2-3', address_en: 'Private Street, Osaka' }
  const faqs = addressAreaFaqs(facts, true)
  expect(faqs).toHaveLength(2)
  expect(draftCandidates('can i choose Osaka Fu ?', faqs)[0]?.id).toBe('address_prefecture_en')
  for (const faq of faqs) {
    expect(faq.autoSendOk).toBe(false)
    expect(answerForModel(faq.template, facts)).not.toMatch(/Private|非公開|1-2-3|000-0000|visa|passport/i)
    expect(answerForModel(faq.template, facts)).toContain('Osaka-fu')
  }
})

it('does not infer a prefecture from an unconfirmed fact, city name or another address', () => {
  const absent: Facts[] = [
    { address_en: 'Osaka, Japan' },
    { address_ja: '大阪市架空区' },
    { address_ja: '東京都架空区' },
    { address_ja: '以前は大阪府' },
  ]
  for (const facts of absent) expect(addressAreaFaqs(facts, true)).toEqual([])
  expect(addressAreaFaqs({ address_ja: '大阪府大阪市架空区' }, false)).toEqual([])
})
