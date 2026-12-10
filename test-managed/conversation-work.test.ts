import { expect, it } from 'vitest'
import { conversationWorkSummary } from '../src/managed/conversation-work'
import type { InboxDto } from '../src/managed/ui-contracts'
const item = (id: string, question: string, extra: Partial<InboxDto> = {}) =>
  ({
    id,
    status: 'review',
    reason: 'semantic_faq_unclear',
    urgent: false,
    brief: { unanswered: [question] },
    ...extra,
  }) as InboxDto
it('shows an older open question together with a newer question and collapses only identical display labels', () => {
  const rows = [item('new', '貸出の準備'), item('old', '入室時刻'), item('copy', '入室時刻')]
  const summary = conversationWorkSummary(rows)
  expect(summary).toMatchObject({ openRecords: 3, questions: ['貸出の準備', '入室時刻'], hiddenQuestions: 0 })
  expect(rows.map(r => r.status)).toEqual(['review', 'review', 'review'])
})
it('keeps only current work in the summary, including a confirmation task attached to a non-question', () => {
  expect(
    conversationWorkSummary([
      item('done', '終了済み', { status: 'closed' }),
      item('thanks', 'お礼', { reason: 'no_request_detected' }),
      item('task', '提出の確認', {
        reason: 'no_request_detected',
        sharedWork: { state: 'pending' } as InboxDto['sharedWork'],
      }),
    ]),
  ).toMatchObject({ openRecords: 1, questions: ['提出の確認'] })
})
it('preserves a bounded preview and warns when the records have different assignees or work states', () => {
  const rows = Array.from({ length: 5 }, (_, i) =>
    item(String(i), '確認' + i, {
      sharedWork: { state: i ? 'pending' : 'in_progress', assigneeId: i ? null : 'owner' } as InboxDto['sharedWork'],
    }),
  )
  expect(conversationWorkSummary(rows)).toMatchObject({
    openRecords: 5,
    questions: ['確認0', '確認1', '確認2'],
    hiddenQuestions: 2,
    mixedWorkStates: true,
  })
})
