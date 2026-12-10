import { expect, it } from 'vitest'
import { explicitGuestChange } from '../src/managed/guest-change-signal'
import { deterministicBlock, deterministicUrgent, tripwireKinds } from '../src/managed/safety'
import { pendingReply, pendingReplyFocus } from '../src/managed/pending-reply'
import type { StructuredViews } from '../src/managed/notification-structure'
const views = (guestText: string, translationText = ''): StructuredViews => ({
  verified: true,
  automationReady: true,
  issues: [],
  guestText,
  translationText,
  tripwireText: guestText + '\n' + translationText,
  retrievalText: guestText + '\n' + translationText,
})
it.each([
  '2名から3名になりました。',
  '宿泊人数が増えました。',
  'We changed our party size from two guests to three.',
  'Two more adults will stay.',
])('retains explicit party changes without a question mark: %s', text => {
  expect(explicitGuestChange(text)).toBe(true)
  expect(deterministicBlock(text)).toBe('danger_tripwire')
  expect(deterministicUrgent(text)).toBe(false)
  expect(tripwireKinds(text)).toContain('guest_change')
  const r = pendingReply(views(text), 'danger_tripwire')!
  expect(r.metadata).toMatchObject({ version: 'pending-reply-v3', topics: ['guest_change'] })
  expect(pendingReplyFocus(r.metadata).checks.join()).toContain('人数')
  expect(r.draft).not.toMatch(/approved|changed your booking|追加しました|承認しました/)
})
it.each([
  'We are three guests and will arrive tomorrow.',
  '3名で宿泊予定です。',
  'Four guests.',
  'Two people will arrive at 8 PM.',
])('does not invent a reservation change from a party report: %s', text => {
  expect(explicitGuestChange(text)).toBe(false)
  expect(pendingReply(views(text), 'faq_unmatched')).toBeNull()
})
it.each([
  'Is there a changing table for children?',
  'Our group changed its arrival time.',
  'Could you change the towels for our children?',
])('does not mistake unrelated changes for a party change: %s', text => {
  expect(explicitGuestChange(text)).toBe(false)
  expect(tripwireKinds(text)).not.toContain('guest_change')
  expect(pendingReply(views(text), 'faq_unmatched')?.metadata.topics ?? []).not.toContain('guest_change')
})
it('retains full-input safety checks and keeps stored v2 reconstruction', () => {
  expect(pendingReply(views('Two more guests will stay. We are locked out.'), 'danger_tripwire')).toBeNull()
  expect(pendingReply(views('Two more guests will stay.', '火事です。'), 'danger_tripwire')).toBeNull()
  expect(pendingReply(views('Two more guests will stay.'), 'danger_tripwire', null, 'pending-reply-v2')).toBeNull()
})
