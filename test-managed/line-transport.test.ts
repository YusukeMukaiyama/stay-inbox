import { expect, it } from 'vitest'
import { classifyLineResponse } from '../src/managed/line-transport'

it.each([
  [200, null, 'accepted'],
  [409, 'accepted-id', 'accepted'],
  [409, null, 'retry'],
  [429, null, 'retry'],
  [503, null, 'retry'],
  [400, null, 'rejected'],
])('classifies LINE response %i consistently', (status, acceptedId, result) => {
  expect(classifyLineResponse(status, acceptedId)).toBe(result)
})
