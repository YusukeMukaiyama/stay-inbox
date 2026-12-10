import { expect, it } from 'vitest'
import {
  prepareReferenceRelease,
  referenceVarsTransition,
  validAiBindings,
  REFERENCE_FLAGS,
} from '../scripts/managed/reference-release'

it('limits activation and disable transitions to three explicit flags', () => {
  const before = { SEND_ENABLED: 'false', BETA_ENABLED: 'true' }
  const after = { ...before, ...Object.fromEntries(REFERENCE_FLAGS.map(k => [k, 'true'])) }
  expect(referenceVarsTransition(before, after)).toBe(true)
  expect(
    referenceVarsTransition(after, {
      ...after,
      REFERENCE_REPLIES_ENABLED: 'false',
      REFERENCE_REPLIES_LINE_ENABLED: 'false',
    }),
  ).toBe(true)
  const changes: Record<string, string>[] = [
    { SEND_ENABLED: 'true' },
    { BETA_ENABLED: 'false' },
    { PRIVATE_USER_HASHES: '[]' },
    { REFERENCE_REPLIES_LINE_ENABLED: 'false' },
  ]
  for (const change of changes) expect(referenceVarsTransition(before, { ...after, ...change })).toBe(false)
})
it('prepares release and rollback without altering resources or the source object', () => {
  const c = {
    vars: { SEND_ENABLED: 'false' },
    name: 'test',
    d1_databases: [{ binding: 'DB', database_id: 'synthetic' }],
    observability: { redact_query_string: true },
  }
  const source = JSON.stringify(c)
  const p = prepareReferenceRelease(source)
  expect(p.release.ai).toEqual({ binding: 'AI' })
  expect(p.release.d1_databases).toEqual(c.d1_databases)
  expect(p.rollback.ai).toBeUndefined()
  expect(p.rollback.vars.SEND_ENABLED).toBe('false')
  expect(p.rollback.vars.LINE_QUESTIONS_ONLY_ENABLED).toBe('true')
  expect(p.rollback.vars.REFERENCE_REPLIES_ENABLED).toBe('false')
  expect(p.rollback.vars.REFERENCE_REPLIES_LINE_ENABLED).toBe('false')
  expect(JSON.stringify(c)).toBe(source)
  expect(() => prepareReferenceRelease(JSON.stringify({ ...c, ai: { binding: 'OTHER' } }))).toThrow()
})
it('accepts only one intended AI binding, and no AI after rollback', () => {
  expect(validAiBindings([{ type: 'ai', name: 'AI' }], true)).toBe(true)
  expect(validAiBindings([], false)).toBe(true)
  expect(validAiBindings([{ type: 'ai', name: 'OTHER' }], true)).toBe(false)
  expect(
    validAiBindings(
      [
        { type: 'ai', name: 'AI' },
        { type: 'ai', name: 'OTHER' },
      ],
      true,
    ),
  ).toBe(false)
  expect(validAiBindings([{ type: 'ai', name: 'AI' }], false)).toBe(false)
})
