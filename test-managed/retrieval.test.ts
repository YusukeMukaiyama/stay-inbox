import { expect, it } from 'vitest'
import { candidates, assessmentPlan } from '../src/managed/safety'
import type { Faq } from '../src/managed/types'
const garbage: Faq = {
  id: 'garbage_ja',
  language: 'ja',
  category: 'house_rules',
  patterns: ['ゴミ箱が満杯', 'ゴミ回収', '瓶と缶', 'ゴミの捨て場所'],
  template: '瓶・缶とそれ以外を分ける。',
  autoSendOk: false,
}
it('retrieves approved garbage instructions across kana spelling and separated one-character nouns', () => {
  expect(
    candidates('飲み終えた瓶や缶は、ほかのごみとは分けておけばよいでしょうか。', [garbage]).map(f => f.id),
  ).toContain('garbage_ja')
  expect(
    candidates('分別の区分を知りたいです。「瓶・缶」と「それ以外」の二つに分けるやり方で合っていますか。', [
      garbage,
    ]).map(f => f.id),
  ).toContain('garbage_ja')
})
it('normalizes Wi-Fi punctuation for retrieval without treating a keyword hit as safety approval', () => {
  const faq: Faq = {
    ...garbage,
    id: 'wifi_en',
    language: 'en',
    category: 'wifi',
    patterns: ['wifi network'],
    template: 'Guest network',
  }
  expect(candidates('Wi‑Fi network details please', [faq]).map(f => f.id)).toEqual(['wifi_en'])
  expect(candidates('Could you tell me the Wi-Fi password?', [{ ...faq, patterns: ['wifi password'] }])).toHaveLength(1)
  expect(assessmentPlan('Wi-Fi password and a refund please', [faq], {}).reason).toBe('danger_tripwire')
  expect(candidates('Could you book a taxi?', [garbage, faq])).toEqual([])
})
