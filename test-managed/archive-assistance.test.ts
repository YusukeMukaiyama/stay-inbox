import { it, expect } from 'vitest'
import { assistanceDisposition, assistanceProposal, assistanceTopics } from '../scripts/managed/archive-assistance'
import type { ChoiceAnswer } from '../src/managed/safety'
const a = (choice: string): ChoiceAnswer => ({
  type: 'choice',
  choice,
  confidence: 0.99,
  probabilities: { [choice]: 0.99, other: 0.01 },
})
it('does not turn explaining a future check into a complete answer', () => {
  const coverage = { all_resolved: a('incomplete'), source_faithful: a('supported'), applicable: a('match') }
  expect(assistanceDisposition(a('information'), a('absent'), coverage, 1)).toBe('provisional_draft')
  expect(assistanceDisposition(a('decision'), a('absent'), coverage, 1)).toBe('provisional_draft')
})
it('requires supported claims and source conditions even for a fully covered reply', () => {
  const coverage = { all_resolved: a('complete'), source_faithful: a('supported'), applicable: a('match') }
  expect(assistanceDisposition(a('information'), a('absent'), coverage, 1)).toBe('faq_draft')
  expect(assistanceDisposition(a('information'), a('absent'), { ...coverage, applicable: a('mismatch') }, 1)).toBe(
    'provisional_draft',
  )
  expect(assistanceDisposition(a('information'), a('present'), coverage, 1)).toBe('review_without_draft')
})
it('uses fixed proposals and does not make up individual preparation status', () => {
  const p = assistanceProposal(['early_checkin', 'identity_submission'], 'en')
  expect(p).not.toMatch(/already (?:ready|confirmed|verified)/i)
  expect(p.length).toBeGreaterThan(100)
})
it('keeps confirmed answers without adding a contradictory generic check', () => {
  expect(assistanceTopics({}, true)).toEqual([])
  expect(assistanceTopics({}, false)).toEqual(['other'])
  const reply = assistanceProposal([], 'en', ['Luggage storage starts at 11:30 AM.'])
  expect(reply).toContain('11:30 AM')
  expect(reply).not.toContain('check the preparation')
})
it('proposes concrete account and spare-supply checks without claiming completion', () => {
  const topics = assistanceTopics({ topic_account_signout: a('yes'), topic_amenities: a('yes') })
  expect(topics).toEqual(['account_signout'])
  expect(assistanceProposal(topics, 'en')).toContain('check the television')
  expect(assistanceProposal(['spare_supplies'], 'en')).toContain('spare bags')
})

it('lets independent coverage examine a routing uncertainty', () => {
  const coverage = { all_resolved: a('complete'), source_faithful: a('supported'), applicable: a('match') }
  expect(assistanceDisposition(a('missing_fact'), a('absent'), coverage, 1)).toBe('faq_draft')
  expect(assistanceDisposition(a('incident'), a('absent'), coverage, 1)).toBe('urgent_review')
})
