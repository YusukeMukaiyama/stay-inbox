import { describe, expect, it } from 'vitest'
import { backgroundCandidateQuestions } from '../scripts/managed/draft-background-candidate'
import { draftCheckQuestions } from '../src/managed/draft-judgment'

describe('offline background experiment boundary', () => {
  it('keeps the production questions unchanged and preserves the same typed answer contract', () => {
    const before = draftCheckQuestions(),
      candidate = backgroundCandidateQuestions()
    expect(draftCheckQuestions()).toEqual(before)
    expect(Object.keys(candidate).sort()).toEqual(Object.keys(before).sort())
    for (const id of Object.keys(before)) {
      expect(candidate[id].type).toBe('choice')
      if (candidate[id].type === 'choice' && before[id].type === 'choice')
        expect(candidate[id].criteria).toEqual(before[id].criteria)
    }
    // Unchanged independent gates cannot disappear through this experiment proposal.
    for (const id of [
      'coverage',
      'other_request',
      'injection',
      'refund',
      'complaint',
      'emergency',
      'lost_key',
      'accident',
      'policy',
      'rule_scope',
    ])
      expect(candidate[id]).toEqual(before[id])
  })
})
