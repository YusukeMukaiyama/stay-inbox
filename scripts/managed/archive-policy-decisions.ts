export interface ArchiveOwnerDecision {
  id: string
  status: 'confirmed' | 'provisional_tbd' | 'rejected'
  confirmed: boolean
}

// "Proceed in this direction, confirm later" permits preparation, not
// promotion into factual answers. Adoption must check the recorded status.
export function requireConfirmedArchivePolicies(
  requiredIds: readonly string[],
  decisions: readonly ArchiveOwnerDecision[],
): void {
  if (new Set(decisions.map(d => d.id)).size !== decisions.length) throw Error('archive_policy_duplicate_decision')
  for (const id of requiredIds) {
    const decision = decisions.find(d => d.id === id)
    if (!decision || decision.status !== 'confirmed' || decision.confirmed !== true)
      throw Error('archive_policy_confirmation_required')
  }
}
