import { readdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { ERROR_MESSAGES, INTERNAL_ERROR_CODES } from '../src/managed/error-messages'

const root = 'src/managed/'
const sources = readdirSync(root)
  .filter(f => f.endsWith('.ts') && !['ui-assets.generated.ts', 'error-messages.ts'].includes(f))
  .map(f => readFileSync(root + f, 'utf8'))
  .join('\n')
const thrown = new Set([...sources.matchAll(/(?:fail\(|new ManagedError\()\s*'([a-z_]+)'/g)].map(m => m[1]))
// Codes produced by the Worker's top-level error handler rather than fail().
for (const code of ['invalid_input', 'body_too_large', 'operation_failed', 'connection_capacity_exceeded'])
  thrown.add(code)

it('classifies every error code as owner-facing text or internal', () => {
  const unclassified = [...thrown].filter(code => !(code in ERROR_MESSAGES) && !INTERNAL_ERROR_CODES.has(code))
  expect(unclassified).toEqual([])
})
it('keeps the two lists disjoint and the internal list current', () => {
  expect(Object.keys(ERROR_MESSAGES).filter(code => INTERNAL_ERROR_CODES.has(code))).toEqual([])
  expect([...INTERNAL_ERROR_CODES].filter(code => !thrown.has(code))).toEqual([])
})
