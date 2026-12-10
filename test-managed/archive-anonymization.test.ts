import { it, expect } from 'vitest'
import { archiveAnonymizer, archivePrivacyApproval } from '../scripts/managed/archive-anonymization'
import { digest } from '../scripts/managed/airbnb-archive'

it('removes identifiers while preserving the operational time boundary and guest count', () => {
  const a = archiveAnonymizer(['Example Guest', 'Example Street']),
    text = a.redact(
      'Example Guest at Example Street: all 4 of us before 11:30? email a@example.test https://example.test PIN code is 9128',
    )
  expect(text).not.toContain('Example')
  expect(text).not.toContain('9128')
  expect(text).not.toMatch(/\d|@|https:/)
  expect(Object.values(a.semanticValues())).toContainEqual({ kind: 'clock_time', minutesAfterMidnight: 690 })
  expect(Object.values(a.semanticValues())).toContainEqual({ kind: 'quantity', value: 4, unit: 'people' })
  expect(a.review().reviewed).toBe(false)
})
it('keeps the same time slot across a prior rule and a follow-up question', () => {
  const a = archiveAnonymizer([]),
    before = a.redact('Luggage after 11:30.'),
    after = a.redact('Can I arrive before 11:30?')
  expect(before.match(/\[time_[a-z]+\]/)?.[0]).toBe(after.match(/\[time_[a-z]+\]/)?.[0])
  expect(a.redact('4 PM')).toMatch(/\[time_[a-z]+\]/)
  expect(Object.values(a.semanticValues())).toContainEqual({ kind: 'clock_time', minutesAfterMidnight: 960 })
})
it('requires review of the exact complete payload and rejects a changed or residual address', () => {
  const a = archiveAnonymizer([]),
    payload = {
      guestText: a.redact('Before 11:30 for 3 guests?'),
      priorDialogue: [],
      semanticValues: a.semanticValues(),
    },
    review = { reviewed: true, payloadSha256: digest(JSON.stringify(payload)) }
  expect(archivePrivacyApproval(payload, review).reviewed).toBe(true)
  expect(() => archivePrivacyApproval({ ...payload, guestText: 'Changed' }, review)).toThrow(
    'archive_privacy_review_required',
  )
  const unsafe = { ...payload, guestText: 'send to a@example.test' }
  expect(() =>
    archivePrivacyApproval(unsafe, { reviewed: true, payloadSha256: digest(JSON.stringify(unsafe)) }),
  ).toThrow('archive_privacy_residual_identifier')
})
it('does not protect an entry PIN as an operational quantity', () => {
  const a = archiveAnonymizer([]),
    s = a.redact('PIN code is 【9128】, arrival 11:30, 2人')
  expect(s).not.toContain('9128')
  expect(Object.values(a.semanticValues()).some(v => 'value' in v && v.value === 9128)).toBe(false)
})
it('rejects fields outside the explicitly reviewed transport schema', () => {
  const payload = { guestText: 'hello', priorDialogue: [], semanticValues: {}, rawEmail: 'a@example.test' }
  expect(() =>
    archivePrivacyApproval(payload, { reviewed: true, payloadSha256: digest(JSON.stringify(payload)) }),
  ).toThrow('archive_privacy_payload_invalid')
  const hidden = {
    guestText: 'hello',
    priorDialogue: [],
    semanticValues: { time_a: { kind: 'clock_time' as const, minutesAfterMidnight: 690, extra: 'a@example.test' } },
  }
  expect(() =>
    archivePrivacyApproval(hidden, { reviewed: true, payloadSha256: digest(JSON.stringify(hidden)) }),
  ).toThrow('archive_privacy_semantic_value_invalid')
})
it('does not remove short personal names from the middle of ordinary words', () => {
  const a = archiveAnonymizer(['Li', 'ue', '婧']),
    text = a.redact('Li and 婧: guests are willing to travel.')
  expect(text).toBe('[redacted] and [redacted]: guests are willing to travel.')
})
it('preserves decimal dimensions and dotted am/pm times required for applicability', () => {
  const a = archiveAnonymizer([]),
    text = a.redact('2米 or 1.8M wide? We arrive at 7.30am with 4 guests.')
  expect(text).not.toMatch(/\d/)
  expect(Object.values(a.semanticValues())).toContainEqual({ kind: 'quantity', value: 1.8, unit: 'm' })
  expect(Object.values(a.semanticValues())).toContainEqual({ kind: 'clock_time', minutesAfterMidnight: 450 })
  const p = { guestText: text, priorDialogue: [], semanticValues: a.semanticValues() }
  expect(archivePrivacyApproval(p, { reviewed: true, payloadSha256: digest(JSON.stringify(p)) }).reviewed).toBe(true)
})
it('retains CJK hour qualifiers and pax without inventing a morning or afternoon', () => {
  const a = archiveAnonymizer([]),
    text = a.redact('下午4點前，2pax。저녁9시이후, 3박。PIN code is 9128')
  expect(text).toContain('下午')
  expect(text).toContain('저녁')
  expect(text).not.toMatch(/\d/)
  const values = Object.values(a.semanticValues())
  expect(values).toContainEqual({ kind: 'quantity', value: 4, unit: '點' })
  expect(values).toContainEqual({ kind: 'quantity', value: 9, unit: '시' })
  expect(values).toContainEqual({ kind: 'quantity', value: 2, unit: 'pax' })
  expect(values.some(v => 'minutesAfterMidnight' in v)).toBe(false)
  const p = { guestText: text, priorDialogue: [], semanticValues: a.semanticValues() }
  expect(archivePrivacyApproval(p, { reviewed: true, payloadSha256: digest(JSON.stringify(p)) }).reviewed).toBe(true)
})
