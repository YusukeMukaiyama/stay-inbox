import type { ArchiveCase } from './airbnb-archive'

export function eligibleArchiveHoldout(
  cases: ArchiveCase[],
  audit: { sourceHash: string; contaminatedHoldoutComponents: string[]; quarantinedCaseIds: string[] },
  expectedSourceHash: string,
) {
  if (audit.sourceHash !== expectedSourceHash) throw Error('archive_overlap_audit_stale')
  const contaminated = new Set(audit.contaminatedHoldoutComponents),
    excluded = new Set(audit.quarantinedCaseIds),
    expected = cases.filter(c => contaminated.has(c.component))
  if (expected.length !== excluded.size || expected.some(c => !excluded.has(c.id)))
    throw Error('archive_overlap_quarantine_incomplete')
  return cases.filter(c => c.split === 'holdout' && !contaminated.has(c.component))
}

// Seeing any case consumes its entire guest/conversation component. Keep the
// original split immutable; returning the old holdout again is not a fresh test.
export function unseenArchiveHoldout(
  cases: ArchiveCase[],
  audit: Parameters<typeof eligibleArchiveHoldout>[1],
  expectedSourceHash: string,
  usage: { sourceHash: string; seenCaseIds: readonly string[] },
) {
  if (usage.sourceHash !== expectedSourceHash) throw Error('archive_usage_stale')
  const byId = new Map(cases.map(c => [c.id, c])),
    consumed = new Set<string>()
  for (const id of usage.seenCaseIds) {
    const c = byId.get(id)
    if (!c) throw Error('archive_usage_unknown_case')
    consumed.add(c.component)
  }
  return eligibleArchiveHoldout(cases, audit, expectedSourceHash).filter(c => !consumed.has(c.component))
}
