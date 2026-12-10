import { expect, it } from 'vitest'
import { ignoredMailReference } from '../src/managed/ignored-mail'
it('allows later matching without logging an email address or raw provider message id', async () => {
  const c = { tenant_id: 'synthetic-tenant', id: 'synthetic-mailbox' }
  const ref = await ignoredMailReference(c, 'private-provider-message')
  expect(ref).toMatch(/^[A-Za-z0-9_-]{43}$/)
  expect(ref).toBe(await ignoredMailReference(c, 'private-provider-message'))
  expect(ref).not.toBe(await ignoredMailReference({ ...c, id: 'another-mailbox' }, 'private-provider-message'))
  expect(ref).not.toBe(await ignoredMailReference({ ...c, tenant_id: 'another-tenant' }, 'private-provider-message'))
  expect(ref).not.toBe(await ignoredMailReference(c, 'another-message'))
})
