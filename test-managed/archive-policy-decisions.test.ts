import { it, expect } from 'vitest'
import { requireConfirmedArchivePolicies } from '../scripts/managed/archive-policy-decisions'

it('keeps tentative owner directions out of confirmed factual answers', () => {
  expect(() =>
    requireConfirmedArchivePolicies(['luggage'], [{ id: 'luggage', status: 'provisional_tbd', confirmed: false }]),
  ).toThrow('archive_policy_confirmation_required')
  expect(() =>
    requireConfirmedArchivePolicies(['luggage'], [{ id: 'luggage', status: 'provisional_tbd', confirmed: true }]),
  ).toThrow('archive_policy_confirmation_required')
  expect(() =>
    requireConfirmedArchivePolicies(['luggage'], [{ id: 'luggage', status: 'confirmed', confirmed: false }]),
  ).toThrow('archive_policy_confirmation_required')
  expect(() => requireConfirmedArchivePolicies(['luggage'], [])).toThrow('archive_policy_confirmation_required')
  expect(() =>
    requireConfirmedArchivePolicies(['luggage'], [{ id: 'luggage', status: 'confirmed', confirmed: true }]),
  ).not.toThrow()
})
