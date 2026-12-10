import { expect, it } from 'vitest'
import { inboxWork } from '../src/managed/inbox-work'
it('keeps confirmed non-questions as records without hiding urgent or uncertain work', () => {
  expect(inboxWork({ status: 'review', reason: 'no_request_detected', urgent: false }).kind).toBe('record')
  expect(inboxWork({ status: 'review', reason: 'no_request_detected', urgent: true }).kind).toBe('urgent')
  expect(inboxWork({ status: 'review', reason: 'danger_tripwire', urgent: false }).kind).toBe('check')
  expect(inboxWork({ status: 'closed', reason: 'human_marked_handled', urgent: false }).kind).toBe('done')
  expect(inboxWork({ status: 'closed', reason: 'human_marked_handled', urgent: true }).kind).toBe('done')
  expect(inboxWork({ status: 'sent', reason: 'danger_tripwire', urgent: true }).kind).toBe('done')
  expect(inboxWork({ status: 'closed', reason: 'host_reply_confirmed', urgent: false })).toMatchObject({
    kind: 'done',
    label: '返信検知・自動対応済み',
  })
})
it('keeps a retained draft requiring source review in check, while preserving the non-request contract', () => {
  const draft = {
    status: 'draft_only' as const,
    reason: 'draft_only',
    urgent: false,
    content: { subject: 'Question', body: 'What is the Wi-Fi password?', draft: 'Wi-Fi: Guest' },
  }
  expect(inboxWork(draft).kind).toBe('reply')
  expect(inboxWork({ ...draft, sourceReviewRequired: true }).kind).toBe('check')
  expect(inboxWork({ ...draft, sourceReviewRequired: true, reason: 'no_request_detected' }).kind).toBe('record')
})
