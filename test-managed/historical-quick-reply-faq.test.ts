import { expect, it } from 'vitest'
import { historicalQuickReplyFaqs } from '../src/managed/historical-quick-reply-faq'
import { answerForModel } from '../src/managed/draft-judgment'
import { renderApproved } from '../src/managed/safety'

it('keeps the five-adult arrangement specific to Pine and does not settle Bamboo bedding', () => {
  expect(historicalQuickReplyFaqs('松').find(f => f.id === 'pine_five_adult_bedding_en')?.template).toContain(
    'two guests will share one double bed',
  )
  expect(historicalQuickReplyFaqs('竹').some(f => /five_adult|cot_advance/.test(f.id))).toBe(false)
  expect(historicalQuickReplyFaqs('unknown')).toEqual([])
})
it('uses only the bound property fields for a map issue, keeping values out of model input', () => {
  const faq = historicalQuickReplyFaqs('梅').find(f => f.id === 'plum_map_search_caution_en')!,
    facts = { address_ja: '架空の非公開住所', map_url_en: 'https://example.test/fictional-map' }
  expect(renderApproved(faq.template, {})).toBeNull()
  expect(renderApproved(faq.template, facts)).toContain(facts.address_ja)
  expect(answerForModel(faq.template, facts)).toContain('[address_ja]')
  expect(answerForModel(faq.template, facts)).not.toContain(facts.address_ja)
  expect(historicalQuickReplyFaqs('竹').some(f => /map_search_caution/.test(f.id))).toBe(false)
})
it('retains cot availability checks, excludes unsupported current inventory and never permits automatic sending', () => {
  const cot = historicalQuickReplyFaqs('松').find(f => f.id === 'pine_cot_advance_notice_en')!
  expect(cot.template).toContain('at least one week before arrival')
  expect(cot.template).toContain('confirm availability')
  for (const name of ['松', '竹', '梅'])
    for (const f of historicalQuickReplyFaqs(name)) {
      expect(f.autoSendOk).toBe(false)
      expect(f.template).not.toMatch(
        /earplugs are provided|soundproof mats|passport|11:30|before your check-in guide|\[redacted\]|#\{/i,
      )
    }
})
