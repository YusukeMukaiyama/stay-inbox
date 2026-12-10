import { digest, type ArchiveFiles, type ArchiveCase } from './airbnb-archive'

// Whole-thread mapping is useful as a reference label, but may use information
// supplied after the question. This separate view simulates identity available
// at intake and never promotes a pasted link or a future host reply to evidence.
export function intakeProperty(c: ArchiveCase, files: ArchiveFiles) {
  const labels = new Map<string, string>(),
    owner = String(files.profile.user.id)
  const label = (s: string) =>
    /松|pine/i.test(s) ? '松' : /竹|bamboo/i.test(s) ? '竹' : /梅|plum/i.test(s) ? '梅' : null
  for (const l of files.listings.listings) {
    const p = label(l.nickname ?? '')
    if (p) labels.set(String(l.id), p)
  }
  for (const t of files.templates.templates) {
    const p = label(t.templateMessage?.title ?? '')
    if (p && !/竹.*梅|梅.*竹/.test(t.templateMessage?.title ?? ''))
      for (const e of t.entities ?? []) if (e.entityType === 'LISTING') labels.set(String(e.entityId), p)
  }
  const codes = new Map<string, string>()
  for (const r of files.reservations.reservations)
    if (String(r.hostProfileUrl ?? '').match(/\/users\/(?:show\/)?(\d+)/)?.[1] === owner) {
      const p = labels.get(String(r.hostingUrl ?? '').match(/\/rooms\/(\d+)/)?.[1] ?? '')
      if (p) codes.set(r.confirmationCode, p)
    }
  const thread = files.messages.messageThreads.find((t: any) => 'T' + digest(String(t.id)).slice(0, 20) === c.threadId)
  if (!thread) throw Error('archive_intake_thread_missing')
  const incoming = thread.messagesAndContents.filter((x: any) =>
    c.guestMessageIds.includes('M' + digest(String(x.message.id)).slice(0, 20)),
  )
  if (incoming.length !== c.guestMessageIds.length) throw Error('archive_intake_messages_missing')
  const at = Math.max(...incoming.map((x: any) => Date.parse(x.message.createdAt))),
    lastId = incoming.reduce(
      (a: bigint, x: any) => (BigInt(String(x.message.id)) > a ? BigInt(String(x.message.id)) : a),
      0n,
    )
  const properties = new Set<string>(),
    evidence: { messageId: string; kind: 'provider_reference' | 'reservation_reference'; property: string }[] = []
  for (const x of thread.messagesAndContents) {
    const m = x.message,
      time = Date.parse(m.createdAt)
    if (time > at || (time === at && BigInt(String(m.id)) > lastId) || m.deletedAt) continue
    const content = x.messageContent ?? {},
      v2 = content.messageContentV2?.content ?? ''
    const add = (p: string | undefined, kind: 'provider_reference' | 'reservation_reference') => {
      if (p) {
        properties.add(p)
        evidence.push({ messageId: 'M' + digest(String(m.id)).slice(0, 20), kind, property: p })
      }
    }
    for (const match of v2.matchAll(/\b(?:listingId|hosting_id)\s*=\s*(\d+)|\/rooms\/(\d+)/g))
      add(labels.get(match[1] ?? match[2]), 'provider_reference')
    for (const match of v2.matchAll(/\bconfirmationCode\s*=\s*([A-Z0-9]+)/g))
      add(codes.get(match[1]), 'reservation_reference')
    if (content.textAndReferenceContent?.referenceType === 'home_booking')
      add(codes.get(String(content.textAndReferenceContent.referenceId)), 'reservation_reference')
  }
  return {
    property: properties.size === 1 ? [...properties][0] : null,
    reason:
      properties.size > 1
        ? 'conflicting_provider_references'
        : properties.size
          ? 'provider_or_reservation_reference'
          : 'identity_unavailable_at_intake',
    at: new Date(at).toISOString(),
    evidence,
    wholeThreadReferenceProperty: c.property,
    wholeThreadReferenceEvidence: c.propertyEvidence,
    usesFutureHostAnswer: false as const,
  }
}
