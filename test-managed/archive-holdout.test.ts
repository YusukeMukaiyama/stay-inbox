import { it, expect } from 'vitest'
import { eligibleArchiveHoldout, unseenArchiveHoldout } from '../scripts/managed/archive-holdout'
import type { ArchiveCase } from '../scripts/managed/airbnb-archive'

const rows = [
  { id: 'a', component: 'old_guest', split: 'holdout' },
  { id: 'b', component: 'old_guest', split: 'holdout' },
  { id: 'c', component: 'new_guest', split: 'holdout' },
  { id: 'd', component: 'dev', split: 'development' },
] as ArchiveCase[]
it('excludes every case from a previously inspected guest component', () => {
  const r = eligibleArchiveHoldout(
    rows,
    { sourceHash: 'same', contaminatedHoldoutComponents: ['old_guest'], quarantinedCaseIds: ['a', 'b'] },
    'same',
  )
  expect(r.map(c => c.id)).toEqual(['c'])
})
it('refuses an incomplete quarantine or an audit for a different archive', () => {
  const audit = { sourceHash: 'same', contaminatedHoldoutComponents: ['old_guest'], quarantinedCaseIds: ['a'] }
  expect(() => eligibleArchiveHoldout(rows, audit, 'same')).toThrow('archive_overlap_quarantine_incomplete')
  expect(() => eligibleArchiveHoldout(rows, audit, 'changed')).toThrow('archive_overlap_audit_stale')
})
it('consumes all conversations in a newly used component without changing the split', () => {
  const audit = { sourceHash: 'same', contaminatedHoldoutComponents: [], quarantinedCaseIds: [] },
    before = JSON.stringify(rows)
  expect(unseenArchiveHoldout(rows, audit, 'same', { sourceHash: 'same', seenCaseIds: ['a'] }).map(c => c.id)).toEqual([
    'c',
  ])
  expect(JSON.stringify(rows)).toBe(before)
  expect(() => unseenArchiveHoldout(rows, audit, 'same', { sourceHash: 'changed', seenCaseIds: [] })).toThrow(
    'archive_usage_stale',
  )
  expect(() => unseenArchiveHoldout(rows, audit, 'same', { sourceHash: 'same', seenCaseIds: ['unknown'] })).toThrow(
    'archive_usage_unknown_case',
  )
})
