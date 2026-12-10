import type { ArchiveCase } from './airbnb-archive'

const PRIORITY: Record<string, number> = {
  luggage: 5,
  early_late: 5,
  checkin: 4,
  checkout: 4,
  identity: 4,
  bedding: 3,
  directions: 3,
  amenities: 3,
  garbage: 3,
  incident: 5,
  booking_money: 4,
}
export function curationQueue(cases: ArchiveCase[], maximum = 60) {
  if (!Number.isInteger(maximum) || maximum < 0 || maximum > 60) throw Error('archive_selection_limit_invalid')
  const dev = cases.filter(c => c.split === 'development'),
    groups = new Map<string, ArchiveCase[]>()
  for (const c of dev.filter(c => c.triage === 'question_candidate'))
    for (const topic of c.topics.length ? c.topics : ['other']) {
      const key = (c.property ?? '物件未確定') + '|' + topic,
        g = groups.get(key) ?? []
      g.push(c)
      groups.set(key, g)
    }
  const clusters = [...groups]
    .map(([key, rows]) => ({
      id: key,
      property: rows[0].property,
      topic: key.split('|')[1],
      questions: rows.length,
      casesWithHistoricalReplies: rows.filter(c => c.historicalHostReply.some(m => m.text)).length,
      caseIds: rows.map(c => c.id),
      languages: [...new Set(rows.map(c => c.language))],
      score: rows.length * (PRIORITY[key.split('|')[1]] ?? 1),
      humanApproved: false,
      coverageMeasured: false,
    }))
    .sort((a, b) => b.score - a.score || a.id.localeCompare(b.id))
  const byId = new Map(dev.map(c => [c.id, c])),
    chosen: ArchiveCase[] = [],
    seen = new Set<string>()
  const add = (c: ArchiveCase) => {
    if (chosen.length < maximum && !seen.has(c.id)) {
      chosen.push(c)
      seen.add(c.id)
    }
  }
  // Ensure difficult language strata are represented before filling by priority.
  // Selection is development-only and makes no claim of statistical independence.
  for (const property of ['松', '竹', '梅'])
    for (const language of ['other', 'en', 'ja']) {
      const candidate = dev.find(
        c =>
          c.property === property &&
          c.language === language &&
          c.triage === 'question_candidate' &&
          c.historicalHostReply.some(m => m.text),
      )
      if (candidate) add(candidate)
    }
  // Negative/uncertain examples measure unnecessary drafts as well as coverage.
  for (const kind of ['non_request_candidate', 'uncertain', 'media_context_required'] as const)
    for (const c of dev.filter(c => c.triage === kind).slice(0, 3)) add(c)
  for (let round = 0; round < 5; round++)
    for (const cluster of clusters) {
      const id = cluster.caseIds[round]
      if (id) add(byId.get(id)!)
    }
  return {
    clusters,
    selected: chosen.map(c => ({
      id: c.id,
      property: c.property,
      language: c.language,
      triage: c.triage,
      topics: c.topics,
    })),
    selectionPurpose: 'development_diagnostics_not_holdout_accuracy',
    externalTransmissionApproved: false,
    privacyReviewed: false,
    maximumCases: maximum,
  }
}
