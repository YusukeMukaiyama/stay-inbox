import { it, expect } from 'vitest'
import { curationQueue } from '../scripts/managed/archive-curation'
import type { ArchiveCase } from '../scripts/managed/airbnb-archive'

it('never selects protected cases or turns heuristic clusters into approved facts', () => {
  const rows = Array.from(
    { length: 100 },
    (_, i) =>
      ({
        id: 'q' + i,
        split: i % 2 ? 'holdout' : 'development',
        property: '梅',
        language: 'en',
        triage: 'question_candidate',
        topics: ['luggage'],
        historicalHostReply: [{ text: 'Past answer' }],
      }) as ArchiveCase,
  )
  const r = curationQueue(rows)
  expect(r.selected.length).toBe(5)
  expect(r.selected.every(c => Number(c.id.slice(1)) % 2 === 0)).toBe(true)
  expect(r.clusters[0]).toMatchObject({ questions: 50, humanApproved: false, coverageMeasured: false })
  expect(r.externalTransmissionApproved).toBe(false)
  expect(r.privacyReviewed).toBe(false)
})
it('bounds the whole diagnostic selection including negative and uncertain examples', () => {
  const rows = Array.from(
    { length: 100 },
    (_, i) =>
      ({
        id: 'q' + i,
        split: 'development',
        property: '梅',
        language: 'en',
        triage:
          i < 91
            ? 'question_candidate'
            : i < 94
              ? 'uncertain'
              : i < 97
                ? 'non_request_candidate'
                : 'media_context_required',
        topics: ['topic' + i],
        historicalHostReply: [{ text: 'Past answer' }],
      }) as ArchiveCase,
  )
  const r = curationQueue(rows, 20)
  expect(r.selected.length).toBeLessThanOrEqual(20)
  for (const kind of ['uncertain', 'non_request_candidate', 'media_context_required'])
    expect(r.selected.filter(c => c.triage === kind)).toHaveLength(3)
})
