import type { InboxDto } from './ui-contracts'

// A bounded overview of the records already shown in one conversation. It does
// not establish duplicate identity, close a record, or replace its own work state.
export function conversationWorkSummary(rows: InboxDto[]) {
  const open = rows.filter(
    r =>
      !['closed', 'sent'].includes(r.status) &&
      (r.urgent || r.reason !== 'no_request_detected' || (r.sharedWork && r.sharedWork.state !== 'done')),
  )
  const questions = [
    ...new Set(
      open
        .flatMap(r => {
          const unanswered = r.brief?.unansweredDetails?.map(q => q.question) ?? r.brief?.unanswered
          return unanswered?.length
            ? unanswered
            : r.brief?.questions.length
              ? r.brief.questions
              : r.focus?.checks.length
                ? r.focus.checks
                : [r.work?.nextAction ?? '記録を開いて残る質問を確認してください。']
        })
        .map(q => q.normalize('NFC').trim())
        .filter(Boolean),
    ),
  ]
  const states = new Set(
    open.map(r => JSON.stringify([r.sharedWork?.state ?? 'pending', r.sharedWork?.assigneeId ?? null])),
  )
  return {
    openRecords: open.length,
    questions: questions.slice(0, 3),
    hiddenQuestions: Math.max(0, questions.length - 3),
    mixedWorkStates: states.size > 1,
  }
}
