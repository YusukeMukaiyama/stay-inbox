import { it, expect } from 'vitest'
import { d1CliRows } from '../scripts/managed/d1-cli-result'
it('retains all rows from successful read-query pages', () => {
  expect(d1CliRows('[{"results":[{"n":1}]},{"results":[{"n":2}]}]', false)).toEqual([{ n: 1 }, { n: 2 }])
})
it('does not mistake successful import progress for a failed database write', () => {
  expect(d1CliRows('├ Checking SQL\n└ Imported 2 statements\n{"success":true}', true)).toEqual([])
})
it('does not silently accept a malformed read result', () => {
  expect(() => d1CliRows('├ Checking SQL', false)).toThrow()
})
