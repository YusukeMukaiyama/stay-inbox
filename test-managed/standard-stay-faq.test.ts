import { it, expect } from 'vitest'
import { standardStayFaqs } from '../src/managed/standard-stay-faq'
import { draftCandidates } from '../src/managed/draft-retrieval'
import { renderFaqLanguage } from '../src/managed/faq-translations'

it('provides the confirmed standard times with early arrival left conditional', () => {
  const fs = standardStayFaqs()
  expect(fs).toHaveLength(6)
  expect(fs.every(f => f.autoSendOk === false)).toBe(true)
  expect(fs.find(f => f.id === 'checkin_time_ja')?.template).toContain('16:00')
  expect(fs.find(f => f.id === 'checkout_time_ja')?.template).toContain('11:00')
  const luggage = fs.find(f => f.id === 'luggage_storage_ja')!
  expect(luggage.template).toContain('11:30')
  expect(luggage.template).toContain('確認してから')
  expect(luggage.template).toContain('通常のチェックインは16:00以降')
  expect(luggage.template.indexOf('16:00')).toBeLessThan(luggage.template.indexOf('11:30'))
  expect(luggage.template).toContain('入室許可を意味するものではありません')
})
it('supplies the ordinary entry time in each same-language luggage answer while retaining exception checks', () => {
  const f = standardStayFaqs().find(f => f.id === 'luggage_storage_en')!
  expect(f.template).toContain('Standard check-in is from 4:00 PM.')
  for (const language of ['zh-Hans', 'zh-Hant', 'ko'] as const) {
    const answer = renderFaqLanguage(f, {}, language)
    expect(answer).not.toBeNull()
    expect(answer).toMatch(language === 'ko' ? /오후 4시/ : /16:00/)
    expect(answer).toMatch(language === 'ko' ? /확인한 후/ : /先确|先確/)
    // The subsequent "before that" keeps referring to luggage's 11:30 boundary,
    // rather than accidentally attaching an exception requirement to 16:00.
    expect(answer!.indexOf(language === 'ko' ? '오후 4시' : '16:00')).toBeLessThan(
      answer!.indexOf(language === 'ko' ? '오전 11시 30분' : '11:30'),
    )
  }
})
it('retrieves the standing luggage instruction without inserting an access code or a TBD policy', () => {
  const fs = standardStayFaqs(),
    hits = draftCandidates(
      'Could we drop off our luggage before check-in?',
      fs.filter(f => f.language === 'en'),
    )
  expect(hits.some(f => f.id === 'luggage_storage_en')).toBe(true)
  expect(JSON.stringify(fs)).not.toMatch(/PIN|passport|sofa|暗証番号|身分証|ソファ/)
})
