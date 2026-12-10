import { expect, it } from 'vitest'
import { liveScopeKey, type LiveScope } from '../src/managed/live-review'

// Pinned so a refactor cannot silently reset the usage of an approved intake window:
// the ledger is keyed by this hash, which must not change for an existing run.
it('keeps the budget key of existing beta intake runs', async () => {
  const scope: LiveScope = {
    tenantId: '11111111-1111-4111-8111-111111111111',
    connectionId: '55555555-5555-4555-8555-555555555555',
    emailHash: 'A'.repeat(43),
    labelId: 'INBOX',
    after: 1792678804,
    before: 1793283604,
    maxMessages: 30,
    maxJevCalls: 120,
    maxNotifications: 70,
    beta: { runId: '41eb96fe-3dda-4862-93bd-da6c6b6544ea', paused: false },
  }
  expect(await liveScopeKey(scope)).toBe('4EtrUcab7FG0Wq1tVtGChNZnkl46ngFwVyYOdYIuzHI')
  // Caps, pause and the LINE recipient are not part of the key.
  const olderScope = {
    ...scope,
    maxNotifications: 1,
    beta: { ...scope.beta, paused: true, userId: 'U' + 'a'.repeat(32) },
  }
  expect(await liveScopeKey(olderScope)).toBe('4EtrUcab7FG0Wq1tVtGChNZnkl46ngFwVyYOdYIuzHI')
})
