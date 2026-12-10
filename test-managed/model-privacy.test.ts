import { it, expect } from 'vitest'
import { minimizeModelText, minimizeModelRequest, privateNames } from '../src/managed/model-privacy'
import { structureNotification } from '../src/managed/notification-structure'
import type { Content } from '../src/managed/types'
it('minimizes addresses, contacts, URLs and explicit secrets without removing arrival times or normal requests', () => {
  const text =
    'GuestName asks: Wi-Fi password please? Arrival at 11:30, check-in 16:00, 5 guests. Email a@example.test, +81 90 1234 5678. Map https://example.test/private PIN: 9128. 123 Example Street. Reservation code: ABC12345'
  const output = minimizeModelText(text, ['GuestName'])
  for (const privateValue of [
    'GuestName',
    'a@example.test',
    '1234 5678',
    'example.test/private',
    '9128',
    '123 Example Street',
    'ABC12345',
  ])
    expect(output).not.toContain(privateValue)
  for (const preserved of ['Wi-Fi password please?', '11:30', '16:00', '5 guests']) expect(output).toContain(preserved)
  expect(minimizeModelText('Please change our reservation and tell us the password.', [])).toBe(
    'Please change our reservation and tell us the password.',
  )
})
it('preserves model and source IDs, masks names in nested text, and never changes the original object', () => {
  const input = {
    model: 'jev-1.13.0',
    state: { approved_sources: [{ id: 'GuestName', approved_answer: 'GuestName: https://example.test/private' }] },
    questions: { source_0: { criteria: { answers: 'GuestName answers this' } } },
  }
  const before = JSON.stringify(input),
    output = JSON.parse(minimizeModelRequest(before, ['GuestName']))
  expect(output.model).toBe(input.model)
  expect(output.state.approved_sources[0].id).toBe('GuestName')
  expect(output.state.approved_sources[0].approved_answer).toBe('[person-or-property]: [url]')
  expect(JSON.stringify(input)).toBe(before)
  expect(output.questions.source_0.criteria).toHaveProperty('answers')
})
it('ignores sender segments of an unverified structure', () => {
  const content = {
    body: 'GuestName\nGuest\nWi-Fi?',
    structure: structureNotification(['GuestName', 'Guest', 'Wi-Fi?']),
  } as Content
  expect(privateNames(content, 'Synthetic property')).toEqual(['Synthetic property'])
})
it('preserves a Japanese reaction boundary and a later question directly after a URL', () => {
  expect(minimizeModelText('「See https://example.test/guide」に❤️がつきました', [])).toBe(
    '「See [url]」に❤️がつきました',
  )
  expect(minimizeModelText('https://example.test/map。鍵の場所を教えてください。', [])).toBe(
    '[url]。鍵の場所を教えてください。',
  )
  expect(minimizeModelText('www.example.test/help」では解決しません。助けてください。', [])).toBe(
    '[url]」では解決しません。助けてください。',
  )
})
