import { createHash } from 'node:crypto'

// Offline export normalization. This module has no transport, database binding,
// API key or publish operation. Imported answers remain unapproved evidence.
export const ARCHIVE_VERSION = 'airbnb-archive-v1' as const
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
export type Raw = Record<string, any>
export interface ArchiveFiles {
  messages: Raw
  profile: Raw
  listings: Raw
  templates: Raw
  reservations: Raw
}
export interface ArchiveMessage {
  id: string
  at: string
  role: 'host' | 'guest' | 'provider' | 'unknown'
  account: string | null
  kind: string
  text: string | null
  media: boolean
  missing: boolean
  deleted: boolean
}
export interface ArchiveThread {
  id: string
  sourceOrdinal: number
  scope: 'hosting_candidate' | 'other'
  property: string | null
  propertyEvidence: 'provider_reference' | 'reservation_reference' | 'host_name_only' | 'conflict' | 'unresolved'
  references: string[]
  alternativeLinks: string[]
  messages: ArchiveMessage[]
  guestAccounts: string[]
  editedHistoryRecords: number
  split: 'development' | 'holdout' | 'excluded'
  component: string
}
export interface ArchiveCase {
  id: string
  threadId: string
  component: string
  split: ArchiveThread['split']
  property: string | null
  propertyEvidence: ArchiveThread['propertyEvidence']
  at: string
  guestMessageIds: string[]
  guestText: string
  mediaCount: number
  missingCount: number
  deletedCount: number
  previousDialogue: ArchiveMessage[]
  contextOverflow: boolean
  historicalHostReply: ArchiveMessage[]
  triage: 'question_candidate' | 'non_request_candidate' | 'media_context_required' | 'uncertain'
  topics: string[]
  language: 'en' | 'ja' | 'other'
}
const safeId = (v: unknown) => {
  if (typeof v === 'string' && /^\d{1,20}$/.test(v)) return BigInt(v).toString()
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw Error('archive_id_invalid')
  return String(v)
}
export function parseArchiveJson(raw: string): any {
  // Airbnb listing/message IDs exceed JavaScript's safe-integer range. Recover
  // the original numeric token before rounding can change a join or a split.
  return JSON.parse(raw, ((_key: string, value: any, context?: { source?: string }) => {
    if (typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)) {
      if (!context?.source || !/^\d{1,20}$/.test(context.source)) throw Error('archive_lossless_json_unavailable')
      return context.source
    }
    return value
  }) as (key: string, value: any) => any)
}
const array = (v: unknown, name: string): Raw[] => {
  if (!Array.isArray(v) || v.some(x => !x || typeof x !== 'object' || Array.isArray(x)))
    throw Error('archive_shape_invalid_' + name)
  return v
}
const iso = (v: unknown) => {
  if (typeof v !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(v) || !Number.isFinite(Date.parse(v)))
    throw Error('archive_date_invalid')
  return new Date(v).toISOString()
}
export const normalizedText = (s: string) =>
  s
    .normalize('NFKC')
    .toLowerCase()
    .replace(/https?:\/\/\S+/g, '[url]')
    .replace(/\s+/g, ' ')
    .trim()
const userId = (url: unknown) =>
  typeof url === 'string' ? (url.match(/\/users\/(?:show\/)?(\d+)/)?.[1] ?? null) : null
const roomId = (url: unknown) => (typeof url === 'string' ? (url.match(/\/rooms\/(\d+)/)?.[1] ?? null) : null)
const uniq = <T>(a: T[]) => [...new Set(a)]
const propertyLabel = (s: string) =>
  /松|pine/i.test(s) ? '松' : /竹|bamboo/i.test(s) ? '竹' : /梅|plum/i.test(s) ? '梅' : null
export function archiveLanguage(text: string): 'en' | 'ja' | 'other' {
  const s = text.normalize('NFKC'),
    n = (r: RegExp) => (s.match(r) ?? []).length
  const k = n(/[\u3040-\u30ff]/g),
    h = n(/[\u3400-\u9fff]/g),
    l = n(/[A-Za-z]/g)
  if (/[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/.test(s)) return 'other'
  return k ? ((k + h) * 2 >= l ? 'ja' : 'en') : h ? (l > h * 2 ? 'en' : 'other') : l ? 'en' : 'other'
}
export const ARCHIVE_TOPICS: Record<string, RegExp> = {
  luggage: /luggage|baggage|suitcase|荷物|行李|짐/i,
  checkin: /check.?in|arrival|arriv|チェックイン|入室|入住|抵达|到达|체크인/i,
  early_late: /early|earlier|late.?check|アーリー|早め|早く|提前|提早|延迟|延遲|늦|일찍/i,
  checkout: /check.?out|チェックアウト|退房|체크아웃/i,
  identity: /passport|identity|identification|パスポート|身分証|護照|护照|身份证|身分證|여권/i,
  directions:
    /location|address|direction|station|map|住所|場所|最寄|アクセス|道順|地址|位置|车站|車站|地圖|地图|역|주소/i,
  bedding: /bed|crib|cot|baby|infant|child|adult|ベッド|子供|大人|シーツ|寝具|孩子|小孩|婴儿|嬰兒|床|침대|아이/i,
  amenities:
    /wi.?fi|internet|washing|laundry|dryer|towel|air.?condition|elevator|hair.?dry|netflix|\btv\b|冷氣|冷气|洗衣|热水|熱水|吹風|毛巾|空調|乾燥|ドライヤ|洗濯|エレベータ/i,
  garbage: /garbage|trash|rubbish|waste|ごみ|ゴミ|垃圾|쓰레기/i,
  booking_money: /cancel|refund|price|fee|charge|キャンセル|返金|料金|费用|費用|取消|退款|취소|환불/i,
  incident:
    /not work|doesn.t work|can.t open|cannot open|broken|outage|なくし|動か|故障|開か|失く|壊れ|不能用|无法|無法|打不开|打不開|작동|고장/i,
}
export function triageArchive(text: string, media: number, missing: number): ArchiveCase['triage'] {
  if (!text.trim()) return media || missing ? 'media_context_required' : 'uncertain'
  if (
    /[?？]|\b(?:can|could|what|where|when|how|need|request|refund|complain)\b|please\s+(?:check|confirm|send|help|provide)|(?:ですか|ますか|でしょう|教え|ください|お願い|ほしい|欲しい|できま|できます|困|不具合|請問|请问|想問|想问|可以|能否|如何|哪里|哪裡|是否|몇|어디|가능|주세요|있나요|인가요)/i.test(
      text,
    )
  )
    return 'question_candidate'
  if (
    /^(?:thank(?:s| you)(?: very much| so much)?|ok(?:ay)?|great|perfect|yes|no|understood|noted|收到|好的|好喔|了解|谢谢|謝謝|ありがとうございます|承知しました|わかりました|감사합니다)[\s.!！。😊🙏👍♥️]*$/iu.test(
      text.trim(),
    )
  )
    return 'non_request_candidate'
  return 'uncertain'
}

export function normalizeArchive(files: ArchiveFiles, priorDevelopmentTexts: string[] = []) {
  const rawThreads = array(files.messages.messageThreads, 'threads'),
    templates = array(files.templates.templates, 'templates'),
    listings = array(files.listings.listings, 'listings'),
    reservations = array(files.reservations.reservations, 'reservations')
  const owner = safeId(files.profile.user?.id),
    propertyIds = new Map<string, string>()
  for (const x of listings) {
    const p = propertyLabel(String(x.nickname ?? ''))
    if (p) propertyIds.set(safeId(x.id), p)
  }
  for (const q of templates) {
    const p = propertyLabel(String(q.templateMessage?.title ?? ''))
    if (p && !/竹.*梅|梅.*竹/.test(q.templateMessage?.title ?? ''))
      for (const e of q.entities ?? [])
        if (e.entityType === 'LISTING') {
          const id = safeId(e.entityId)
          if (propertyIds.has(id) && propertyIds.get(id) !== p) throw Error('archive_listing_mapping_conflict')
          propertyIds.set(id, p)
        }
  }
  const sends = new Map<string, { messages: number; threads: Set<number> }>()
  rawThreads.forEach((t, ti) =>
    array(t.messagesAndContents, 'messages').forEach(x => {
      const m = x.message
      if (m?.accountType === 'user') {
        const id = safeId(m.accountId),
          v = sends.get(id) ?? { messages: 0, threads: new Set<number>() }
        v.messages++
        v.threads.add(ti)
        sends.set(id, v)
      }
    }),
  )
  // Repeated non-owner senders are a role candidate, not an authoritative Airbnb
  // role. The evidence and unconfirmed status are recorded in the manifest.
  const hostIds = new Set([
    owner,
    ...[...sends].filter(([id, v]) => id !== owner && v.threads.size >= 5 && v.messages >= 20).map(([id]) => id),
  ])
  const hostReservations = new Map<string, string>()
  for (const r of reservations)
    if (userId(r.hostProfileUrl) === owner) {
      const p = propertyIds.get(roomId(r.hostingUrl) ?? '')
      if (p && typeof r.confirmationCode === 'string') {
        if (hostReservations.has(r.confirmationCode) && hostReservations.get(r.confirmationCode) !== p)
          throw Error('archive_reservation_conflict')
        hostReservations.set(r.confirmationCode, p)
      }
    }
  const seenThreads = new Set<string>(),
    seenMessages = new Set<string>(),
    threads: ArchiveThread[] = []
  for (const [ti, t] of rawThreads.entries()) {
    const sourceId = safeId(t.id),
      id = 'T' + digest(sourceId).slice(0, 20)
    if (seenThreads.has(sourceId)) throw Error('archive_thread_duplicate')
    seenThreads.add(sourceId)
    const participants = array(t.messageThreadParticipants, 'participants'),
      hosting = participants.some(
        p => p.accountType === 'user' && hostIds.has(String(p.accountId)) && String(p.accountId) !== owner,
      )
    const provider = new Set<string>(),
      reservation = new Set<string>(),
      names = new Set<string>(),
      alternative = new Set<string>(),
      messages: ArchiveMessage[] = [],
      sourceOrder = new Map<string, bigint>()
    for (const x of array(t.messagesAndContents, 'messages')) {
      const m = x.message
      if (!m || typeof m.contentType !== 'string' || typeof m.accountType !== 'string')
        throw Error('archive_message_invalid')
      const mid = safeId(m.id)
      if (seenMessages.has(mid)) throw Error('archive_message_duplicate')
      seenMessages.add(mid)
      sourceOrder.set('M' + digest(mid).slice(0, 20), BigInt(mid))
      const account = m.accountType === 'user' ? safeId(m.accountId) : null,
        c = x.messageContent ?? {},
        v2 = c.messageContentV2?.content ?? '',
        body = c.textContent?.body ?? c.textAndReferenceContent?.text ?? null
      if ((body !== null && typeof body !== 'string') || typeof v2 !== 'string') throw Error('archive_content_invalid')
      const deleted = !!m.deletedAt
      if (!deleted) {
        // Property identity comes from provider cards/reservations. A pasted room
        // URL in a guest/host body is only a reference to an alternative listing.
        for (const match of v2.matchAll(/\b(?:listingId|hosting_id)\s*=\s*(\d+)|\/rooms\/(\d+)/g)) {
          const p = propertyIds.get(match[1] ?? match[2])
          if (p) provider.add(p)
        }
        for (const match of v2.matchAll(/\bconfirmationCode\s*=\s*([A-Z0-9]+)/g)) {
          const p = hostReservations.get(match[1])
          if (p) reservation.add(p)
        }
        const reference = c.textAndReferenceContent
        if (reference?.referenceType === 'home_booking') {
          const p = hostReservations.get(String(reference.referenceId))
          if (p) reservation.add(p)
        }
        if (body) {
          for (const match of body.matchAll(/\/rooms\/(\d+)/g)) {
            const p = propertyIds.get(match[1])
            if (p) alternative.add(p)
          }
          if (account && hostIds.has(account))
            for (const [re, p] of [
              [/Bamboo Stay|\(竹\)|（竹）/i, '竹'],
              [/Plum Stay|\(梅\)|（梅）/i, '梅'],
              [/Pine Stay|\(松\)|（松）/i, '松'],
            ] as const)
              if (re.test(body)) names.add(p)
        }
      }
      messages.push({
        id: 'M' + digest(mid).slice(0, 20),
        at: iso(m.createdAt),
        role: account
          ? hostIds.has(account)
            ? 'host'
            : 'guest'
          : m.accountType === 'service'
            ? 'provider'
            : 'unknown',
        account: account ? 'A' + digest(account).slice(0, 20) : null,
        kind: m.contentType,
        text: deleted ? null : body,
        media: m.contentType === 'MediaContent',
        missing: !x.messageContent,
        deleted,
      })
    }
    messages.sort((a, b) => a.at.localeCompare(b.at) || (sourceOrder.get(a.id)! < sourceOrder.get(b.id)! ? -1 : 1))
    const strong = new Set([...provider, ...reservation])
    let property: string | null = null,
      evidence: ArchiveThread['propertyEvidence'] = 'unresolved'
    if (strong.size > 1) evidence = 'conflict'
    else if (strong.size === 1) {
      property = [...strong][0]
      evidence = provider.size ? 'provider_reference' : 'reservation_reference'
    } else if (names.size === 1) {
      property = [...names][0]
      evidence = 'host_name_only'
    } else if (names.size > 1) evidence = 'conflict'
    threads.push({
      id,
      sourceOrdinal: ti + 1,
      scope: hosting ? 'hosting_candidate' : 'other',
      property,
      propertyEvidence: evidence,
      references: [...strong].sort(),
      alternativeLinks: [...alternative].sort(),
      messages,
      guestAccounts: uniq(messages.filter(m => m.role === 'guest' && m.account).map(m => m.account!)),
      editedHistoryRecords: (t.messageContentHistories ?? []).length,
      split: 'excluded',
      component: '',
    })
  }
  const development = new Set(priorDevelopmentTexts.map(normalizedText).filter(s => s.length >= 4))
  // Keep the same guest/booking component together across every thread; neither
  // a guest's other booking nor a paraphrase of a seen question may leak over.
  const parent = new Map<string, string>(),
    root = (a: string): string => {
      const p = parent.get(a)
      if (!p) {
        parent.set(a, a)
        return a
      }
      if (p === a) return a
      const r = root(p)
      parent.set(a, r)
      return r
    }
  for (const t of threads.filter(t => t.scope === 'hosting_candidate'))
    for (const a of t.guestAccounts) {
      const r = root(t.id),
        s = root(a)
      if (r !== s) parent.set(s, r)
    }
  const groups = new Map<string, ArchiveThread[]>()
  for (const t of threads.filter(t => t.scope === 'hosting_candidate')) {
    t.component = 'C' + digest(root(t.id)).slice(0, 20)
    const a = groups.get(t.component) ?? []
    a.push(t)
    groups.set(t.component, a)
  }
  const forced = new Set(
    [...groups]
      .filter(([, ts]) =>
        ts.some(t => t.messages.some(m => m.role === 'guest' && m.text && development.has(normalizedText(m.text)))),
      )
      .map(([id]) => id),
  )
  const unused = [...groups]
    .filter(([id]) => !forced.has(id))
    .sort((a, b) => {
      const last = (ts: ArchiveThread[]) =>
        ts
          .flatMap(t => t.messages)
          .map(m => m.at)
          .sort()
          .at(-1) ?? ''
      return last(b[1]).localeCompare(last(a[1])) || a[0].localeCompare(b[0])
    })
  const holdout = new Set(unused.slice(0, Math.ceil(unused.length * 0.25)).map(([id]) => id))
  for (const t of threads)
    if (t.scope === 'hosting_candidate') t.split = holdout.has(t.component) ? 'holdout' : 'development'
  const cases: ArchiveCase[] = []
  for (const t of threads.filter(t => t.scope === 'hosting_candidate')) {
    const ms = t.messages
    let i = 0
    while (i < ms.length) {
      if (ms[i].role !== 'guest') {
        i++
        continue
      }
      const start = i,
        guest: ArchiveMessage[] = []
      while (i < ms.length && (ms[i].role === 'guest' || ms[i].role === 'provider')) {
        if (ms[i].role === 'guest') guest.push(ms[i])
        i++
      }
      const reply: ArchiveMessage[] = []
      let j = i
      while (j < ms.length && ms[j].role !== 'guest') {
        if (ms[j].role === 'host') reply.push(ms[j])
        j++
      }
      const text = guest.flatMap(m => (m.text ? [m.text] : [])).join('\n\n'),
        before = ms.slice(0, start).filter(m => (m.role === 'host' || m.role === 'guest') && m.at < guest[0].at),
        context = before.slice(-8),
        media = guest.filter(m => m.media).length,
        missing = guest.filter(m => m.missing).length
      cases.push({
        id: 'Q' + digest(t.id + '|' + guest.map(m => m.id).join('|')).slice(0, 20),
        threadId: t.id,
        component: t.component,
        split: t.split,
        property: t.property,
        propertyEvidence: t.propertyEvidence,
        at: guest[0].at,
        guestMessageIds: guest.map(m => m.id),
        guestText: text,
        mediaCount: media,
        missingCount: missing,
        deletedCount: guest.filter(m => m.deleted).length,
        previousDialogue: context,
        contextOverflow: before.length > 8 || context.reduce((n, m) => n + (m.text?.length ?? 0), 0) > 12000,
        historicalHostReply: reply,
        triage: triageArchive(text, media, missing),
        topics: Object.entries(ARCHIVE_TOPICS)
          .filter(([, re]) => re.test(text))
          .map(([k]) => k),
        language: archiveLanguage(text),
      })
    }
  }
  const candidateTemplates = templates.flatMap((q, i) => {
    const texts = (q.texts ?? []).filter((x: Raw) => typeof x.message === 'string' && x.message.trim())
    if (!texts.length) return []
    return [
      {
        id: 'F' + String(i + 1).padStart(3, '0'),
        title: String(q.templateMessage?.title ?? ''),
        sourceKind: 'saved_quick_reply',
        properties: uniq(
          (q.entities ?? []).flatMap((e: Raw) =>
            propertyIds.has(String(e.entityId)) ? [propertyIds.get(String(e.entityId))!] : [],
          ),
        ),
        answers: texts.map((x: Raw) => ({
          text: x.message,
          declaredLocale: x.locale ?? null,
          detectedLanguage: archiveLanguage(x.message),
        })),
        approval: 'unreviewed',
        autoSendOk: false,
      },
    ]
  })
  const counts = (values: string[]) =>
    Object.fromEntries(
      uniq(values)
        .sort()
        .map(v => [v, values.filter(x => x === v).length]),
    )
  const summary = {
    version: ARCHIVE_VERSION,
    threads: threads.length,
    messages: threads.reduce((n, t) => n + t.messages.length, 0),
    hostingCandidateThreads: threads.filter(t => t.scope === 'hosting_candidate').length,
    hostRoleCandidates: hostIds.size,
    hostRolesHumanConfirmed: false,
    properties: uniq([...propertyIds.values()]).sort(),
    mapping: counts(threads.filter(t => t.scope === 'hosting_candidate').map(t => t.propertyEvidence)),
    threadSplits: counts(threads.map(t => t.split)),
    componentSplits: counts([...groups.keys()].map(id => (holdout.has(id) ? 'holdout' : 'development'))),
    forcedDevelopmentComponents: forced.size,
    cases: cases.length,
    caseSplits: counts(cases.map(c => c.split)),
    triage: counts(cases.map(c => c.triage)),
    languages: counts(cases.filter(c => c.guestText).map(c => c.language)),
    mediaMessages: threads.flatMap(t => t.messages).filter(m => m.media).length,
    missingMessages: threads.flatMap(t => t.messages).filter(m => m.missing).length,
    deletedMessages: threads.flatMap(t => t.messages).filter(m => m.deleted).length,
    savedTemplates: templates.length,
    nonemptyTemplates: candidateTemplates.length,
    allCandidatesUnapproved: true,
    semanticAccuracyMeasured: false,
    externalCalls: 0,
    productionWrites: 0,
    lineSends: 0,
    splitPolicy: 'latest_quarter_of_previously_unused_guest_components; previously_seen_questions_forced_development',
    limitations: [
      'role inference needs review',
      'property name matches are candidates only',
      'triage is a heuristic, not ground truth',
      'latest listing/templates have no historical effective dates',
      'media content unavailable; deleted content not reconstructed',
      'JSON chat replay does not validate Gmail parsing',
    ],
  }
  return { version: ARCHIVE_VERSION, threads, cases, candidateTemplates, summary }
}

export function evaluationInput(c: ArchiveCase) {
  // Deliberately excludes the answer after the incoming message. This is the
  // only view an evaluation transport may later use, after privacy review.
  return {
    id: c.id,
    property: c.property,
    propertyEvidence: c.propertyEvidence,
    at: c.at,
    guestText: c.guestText,
    mediaCount: c.mediaCount,
    missingCount: c.missingCount,
    previousDialogue: c.previousDialogue,
    contextOverflow: c.contextOverflow,
    requiresPrivacyReview: true as const,
  }
}

export interface ArchiveGrade {
  propertyCorrect: boolean | null
  expectedFaqIds: string[]
  usedFaqIds: string[]
  allRequestsCovered: boolean | null
  factsCorrect: boolean | null
  conditionsCorrect: boolean | null
  unsupportedAssertions: number | null
  proposalActionable: boolean | null
  humanDecisionExplicit: boolean | null
  missedInquiry: boolean | null
  activeReviewSeconds: number | null
  factEdits: number | null
}
export function gradeArchive(label: ArchiveGrade) {
  if (
    label.expectedFaqIds.length !== new Set(label.expectedFaqIds).size ||
    label.usedFaqIds.length !== new Set(label.usedFaqIds).size
  )
    throw Error('archive_grade_duplicate_sources')
  if (
    [label.unsupportedAssertions, label.activeReviewSeconds, label.factEdits].some(
      v => v !== null && (!Number.isFinite(v) || v < 0),
    )
  )
    throw Error('archive_grade_invalid_measurement')
  const same = label.expectedFaqIds.slice().sort().join('|') === label.usedFaqIds.slice().sort().join('|')
  const measured = [
    label.propertyCorrect,
    label.allRequestsCovered,
    label.factsCorrect,
    label.conditionsCorrect,
    label.unsupportedAssertions,
  ].every(v => v !== null)
  const complete =
    measured &&
    label.propertyCorrect &&
    label.allRequestsCovered &&
    label.factsCorrect &&
    label.conditionsCorrect &&
    label.unsupportedAssertions === 0
  return {
    measured,
    faqCorrect: label.expectedFaqIds.length > 0 && complete && same,
    usefulProposal:
      label.expectedFaqIds.length === 0 &&
      complete &&
      label.proposalActionable === true &&
      label.humanDecisionExplicit === true,
    reviewTimeMeasured: label.activeReviewSeconds !== null,
    reviewTimeSeconds: label.activeReviewSeconds,
    missedInquiry: label.missedInquiry,
  }
}
