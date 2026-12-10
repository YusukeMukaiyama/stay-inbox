export type LineResponseOutcome = 'accepted' | 'retry' | 'rejected'

// Keep both queue implementations on the same retry-key semantics. A timeout,
// 429, 5xx, or unconfirmed 409 is ambiguous and must reuse the same immutable key.
export function classifyLineResponse(status: number, acceptedRequestId: string | null): LineResponseOutcome {
  if (status === 200 || (status === 409 && Boolean(acceptedRequestId))) return 'accepted'
  if (status === 429 || status >= 500 || status === 409) return 'retry'
  return 'rejected'
}
