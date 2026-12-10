import { expect, it } from 'vitest'
import { draftOnlyGuarded, type ManagedEnv } from '../src/managed/types'

const closed = {
  DELIVERY_MODE: 'draft_only',
  GMAIL_ACCESS_MODE: 'readonly',
  SEND_ENABLED: 'false',
  AUTO_SEND_ENABLED: 'false',
}
const guarded = (vars: Record<string, string | undefined>) => draftOnlyGuarded(vars as unknown as ManagedEnv)

it('holds only while every guest email send gate is closed', () => {
  expect(guarded(closed)).toBe(true)
  for (const [key, value] of [
    ['DELIVERY_MODE', 'send'],
    ['GMAIL_ACCESS_MODE', 'send'],
    ['SEND_ENABLED', 'true'],
    ['AUTO_SEND_ENABLED', 'true'],
    ['DELIVERY_MODE', undefined],
    ['SEND_ENABLED', undefined],
    ['AUTO_SEND_ENABLED', ''],
  ] as const)
    expect(guarded({ ...closed, [key]: value })).toBe(false)
})
