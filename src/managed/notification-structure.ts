import { z } from 'zod'
import { htmlToLines } from '../parser'

// Line-level structure of an Airbnb message notification. Provider lines are recognized
// only inside a fully verified layout: the anonymized English fixture (2026-07) and the
// Japanese notifications observed in the bounded pilot (2026-10). Every visible line is
// classified exactly once. Unknown or inconsistent layouts stay one unclassified block,
// so a guest-supplied marker can never remove later text from review or tripwires.
export const STRUCTURE_VERSION = 'airbnb-lines-v1' as const
export const NOTIFICATION_BODY_MAX_CHARS = 8000
export function notificationContextIncomplete(content: {
  body: string
  fullContextAtLimit?: true
  structure?: { warnings: readonly string[] }
}): boolean {
  return (
    content.structure?.warnings.includes('context_truncated') === true ||
    (content.body.length >= NOTIFICATION_BODY_MAX_CHARS && content.fullContextAtLimit !== true)
  )
}

const Kind = z.enum([
  'transport',
  'provider',
  'reservation',
  'sender',
  'guest',
  'translation_notice',
  'translation',
  'unclassified',
])
export type SegmentKind = z.infer<typeof Kind>
const Code = z.string().regex(/^[a-z_]{1,48}$/)
const Segment = z.object({ kind: Kind, start: z.number().int().min(0), end: z.number().int().min(1) }).strict()
function consistent(s: {
  verified: boolean
  layout: string
  issues: string[]
  lineCount: number
  segments: z.infer<typeof Segment>[]
}): boolean {
  let next = 0
  for (const segment of s.segments) {
    if (segment.start !== next || segment.end <= segment.start) return false
    next = segment.end
  }
  if (next !== s.lineCount) return false
  return s.verified
    ? s.issues.length === 0 && s.layout !== 'unknown' && s.segments.some(segment => segment.kind === 'guest')
    : s.issues.length > 0 && s.segments.every(segment => segment.kind === 'unclassified')
}
export const StructureSchema = z
  .object({
    version: z.literal(STRUCTURE_VERSION),
    translationOrder: z.literal('japanese_translation_first').optional(),
    layout: z.enum(['airbnb_en', 'airbnb_ja', 'unknown']),
    verified: z.boolean(),
    issues: z.array(Code).max(16),
    warnings: z.array(Code).max(16),
    lineCount: z.number().int().min(0).max(8000),
    segments: z.array(Segment).max(600),
  })
  .strict()
  .refine(consistent, 'structure_inconsistent')
export type NotificationStructure = z.infer<typeof StructureSchema>

interface Family {
  // Japanese provider lines are matched without spaces; HTML tag boundaries add them.
  layout: 'airbnb_en' | 'airbnb_ja'
  compact: boolean
  safety: RegExp
  reply: RegExp
  hint: RegExp
  translation?: RegExp
  guestRole: RegExp
  otherRole: RegExp
  title: RegExp
  subtitle: RegExp
  checkin: RegExp
  checkout: RegExp
  guests: RegExp
  weekday: RegExp
  date: RegExp
  time: RegExp
  guestCount: RegExp
  footer: RegExp[]
}
const ADDRESS = /^Airbnb Ireland UC ?, \d{1,4} Hanover Quay, Dublin \d{1,2}, Ireland$/
const FAMILIES: Family[] = [
  {
    layout: 'airbnb_en',
    compact: false,
    safety: /^For your protection and safety, always communicate through Airbnb ?\.$/,
    reply: /^Reply$/,
    hint: /^You can also respond by replying directly to this email\.$/,
    guestRole: /^(?:Booker|Guest|Primary guest)$/,
    otherRole: /^(?:Host|Co-?host)$/,
    title: /^Reservation for .+$/,
    subtitle: /^.+ hosted by .+$/,
    checkin: /^Check-?in$/,
    checkout: /^Check-?out$/,
    guests: /^Guests$/,
    weekday: /^(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/,
    date: /^(?:January|February|March|April|May|June|July|August|September|October|November|December) \d{1,2}, \d{4}$/,
    time: /^\d{1,2}:\d{2} ?(?:AM|PM)$/,
    guestCount: /^\d{1,2} (?:adults?|guests?)(?:, \d{1,2} (?:child|children|infants?|pets?))*$/,
    footer: [
      /^Get the app\.$/,
      /^The fastest, easiest way to Airbnb\.$/,
      ADDRESS,
      /^Update your email preferences to choose which emails you get or unsubscribe from this type of email\.$/,
    ],
  },
  {
    layout: 'airbnb_ja',
    compact: true,
    safety: /^安全と保護のため、常にAirbnbを通して連絡するようにしましょう。$/,
    reply: /^返信$/,
    hint: /^こちらのメールに直接ご返信いただくことでも、メッセージスレッドへの返信が可能です。$/,
    translation: /^次の内容は、元のメッセージから自動翻訳されています。$/,
    guestRole: /^(?:予約者|ゲスト)$/,
    otherRole: /^(?:ホスト|共同ホスト|補助ホスト)$/,
    title: /^「.+」での.+のご予約(?:に関する事前承認)?$/,
    subtitle: /^.+さんの.+-.+$/,
    checkin: /^チェックイン$/,
    checkout: /^チェックアウト$/,
    guests: /^ゲスト$/,
    weekday: /^[日月火水木金土]曜日$/,
    date: /^\d{4}年\d{1,2}月\d{1,2}日$/,
    time: /^\d{1,2}:\d{2}$/,
    guestCount: /^大人\d{1,2}名(?:,(?:子ども|乳幼児|ペット)\d{1,2}(?:名|匹)?)*$/,
    footer: [
      /^さっそくアプリをダウンロード。$/,
      /^Airbnbをもっと手軽に。$/,
      // Second wording seen from 2026-11-04: the same two lines without the leading "さっそく".
      /^アプリをダウンロードして$/,
      /^Airbnbでの旅をもっと手軽に$/,
      /^AirbnbIrelandUC,\d{1,4}HanoverQuay,Dublin\d{1,2},Ireland$/,
      /^受信するメールの設定変更や今回のようなメールの配信停止は、メール設定から行えます。$/,
    ],
  },
]
// Gmail's manual-forward header. It can only precede the provider notification.
const FORWARD = /^-{5,} ?(?:Forwarded message|転送メッセージ) ?-{5,}$/,
  HEADER = /^(?:From|Date|Subject|To|Cc|差出人|日付|件名|宛先): ?.+$/
const normalize = (line: string) =>
  line
    .replace(/\p{Cf}/gu, '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()

// A role typed inside a message is only text. The observed provider headers use
// an h2 sender followed by a separate role paragraph; compare their complete
// sequence with the visible line boundaries before trusting a host-last digest.
export function speakerMarkupWarnings(
  html: string | null | undefined,
  body: string,
  fullContextAtLimit = false,
): string[] {
  const lines = body.split('\n').map(normalize)
  const f = FAMILIES.find(f => lines.some(l => f.safety.test(f.compact ? l.replace(/ /g, '') : l)))
  if (!f) return []
  const values = f.compact ? lines.map(l => l.replace(/ /g, '')) : lines
  const start = values.findIndex(l => f.safety.test(l)),
    end = values.findIndex(l => f.reply.test(l))
  if (start < 0 || end <= start) return []
  const visible = lines.flatMap((line, i) =>
    i > start && i < end && (f.guestRole.test(values[i]) || f.otherRole.test(values[i])) ? [[lines[i - 1], line]] : [],
  )
  const header = /<h2\b[^>]*>([\s\S]*?)<\/h2>(?:\s*<\/div>\s*<div\b[^>]*>)?\s*<p\b[^>]*>([^<]+)<\/p>/gi
  const proven = [...(html ?? '').matchAll(header)].flatMap(m => {
    const name = htmlToLines(m[1]).map(normalize).join(' ')
    const role = normalize(m[2]),
      value = f.compact ? role.replace(/ /g, '') : role
    return f.guestRole.test(value) || f.otherRole.test(value) ? [[name, role]] : []
  })
  const complete =
    body.length < NOTIFICATION_BODY_MAX_CHARS || (body.length === NOTIFICATION_BODY_MAX_CHARS && fullContextAtLimit)
  return complete && visible.length > 0 && JSON.stringify(visible) === JSON.stringify(proven)
    ? []
    : ['speaker_markup_unconfirmed']
}
// A digest can be proven by its complete template plus the provider's HTML speaker headers.
// The legacy parser only supports one message and warns on every digest. Resolve that one
// warning here, at fresh ingestion, after validating both proofs; never upgrade saved records.
export function emailNotificationStructure(
  html: string | null | undefined,
  body: string,
  parserWarnings: string[],
  fullContextAtLimit = false,
) {
  const completeAtLimit = fullContextAtLimit && !parserWarnings.includes('context_truncated')
  const markup = speakerMarkupWarnings(html, body, completeAtLimit)
  const { structure, tolerated } = analyse(body.split('\n'), [...parserWarnings, ...markup])
  // A layout read with a tolerated head or tail is good enough for one guest message, but not proof of a digest.
  if (
    structure.verified &&
    markup.length === 0 &&
    tolerated.length === 0 &&
    (body.length < NOTIFICATION_BODY_MAX_CHARS || (body.length === NOTIFICATION_BODY_MAX_CHARS && completeAtLimit))
  )
    structure.warnings = structure.warnings.filter(w => w !== 'message_boundary_ambiguous')
  return structure
}

type Pattern =
  | 'safety'
  | 'reply'
  | 'hint'
  | 'translation'
  | 'guestRole'
  | 'otherRole'
  | 'title'
  | 'subtitle'
  | 'checkin'
  | 'checkout'
  | 'guests'
  | 'weekday'
  | 'date'
  | 'time'
  | 'guestCount'

export function structureNotification(raw: string[], warnings: string[] = []): NotificationStructure {
  return analyse(raw, warnings).structure
}

// The most text outside the message region that no rule recognizes before a guest message is held after all.
const MAX_UNREAD_LINES = 30
const MAX_UNREAD_CHARS = 800
// `tolerated` lists the head or tail checks a guest message went without (see below); it is never stored.
function analyse(raw: string[], warnings: string[]): { structure: NotificationStructure; tolerated: string[] } {
  const tolerated: string[] = []
  return { structure: parse(raw, warnings, tolerated), tolerated }
}

function parse(raw: string[], warnings: string[], tolerated: string[]): NotificationStructure {
  const lines = raw.map(normalize),
    compact = lines.map(l => l.replace(/ /g, '')),
    n = lines.length
  const codes = [...new Set(warnings.filter(w => Code.safeParse(w).success))].slice(0, 16)
  const is = (f: Family, p: Pattern, i: number) => i >= 0 && i < n && !!f[p]?.test(f.compact ? compact[i] : lines[i])
  const any = (p: Pattern, i: number) => FAMILIES.some(f => is(f, p, i))
  const role = (i: number) => any('guestRole', i) || any('otherRole', i),
    marker = (i: number) => any('safety', i) || any('reply', i) || any('hint', i) || any('translation', i)
  const where = (p: Pattern) => lines.flatMap((_, i) => (any(p, i) ? [i] : []))
  const unverified = (layout: NotificationStructure['layout'], issue: string): NotificationStructure => ({
    version: STRUCTURE_VERSION,
    layout,
    verified: false,
    issues: [issue],
    warnings: codes,
    lineCount: n,
    segments: n ? [{ kind: 'unclassified', start: 0, end: n }] : [],
  })
  const safety = where('safety')
  if (safety.length !== 1) return unverified('unknown', 'safety_marker_count')
  const s = safety[0],
    f = FAMILIES.find(f => is(f, 'safety', s))!,
    replies = where('reply'),
    hints = where('hint')
  // The message region runs from the sender line after the safety line to the one Reply marker. That boundary is
  // what protects the guest's text, so it stays exact. Wording around it (the hint under the Reply button, the
  // title and app promotion above, the reservation details and footer below) changes without notice; a problem
  // there is noted in `deferred` and only blocks a mail that is not a plain guest message (see the end).
  const deferred: string[] = []
  if (replies.length !== 1) return unverified(f.layout, 'reply_marker_count')
  const r = replies[0]
  if (!is(f, 'reply', r) || r < s) return unverified(f.layout, 'reply_marker_position')
  if (hints.length !== 1) deferred.push('reply_marker_count')
  else if (hints[0] !== r + 1 || !is(f, 'hint', r + 1)) deferred.push('reply_marker_position')
  if (r < s + 4 || !lines[s + 1] || marker(s + 1) || !role(s + 2)) return unverified(f.layout, 'sender_missing')
  const kinds: SegmentKind[] = new Array(n).fill('unclassified')
  let k = 0
  if (FORWARD.test(lines[0])) {
    kinds[k++] = 'transport'
    while (k < s && HEADER.test(lines[k])) kinds[k++] = 'transport'
  }
  if (f.layout === 'airbnb_ja' && compact[k] === 'アプリですばやく返信。') kinds[k++] = 'provider'
  if (k < s && is(f, 'title', k)) kinds[k++] = 'reservation'
  // Lines above the safety line that are not recognized stay unclassified: still read by the tripwire.
  if (k !== s) deferred.push('preamble_unverified')
  kinds[s] = 'provider'
  // Airbnb renders each message as a sender line, a role line and the text up to the next sender line. A digest
  // holds several such blocks in time order. Role words are read only at these template positions, and a
  // block needs a sender line and at least one text line; anything else stays an unverified layout.
  const roleAt = [s + 2]
  for (let i = s + 3; i < r; i++) if (role(i)) roleAt.push(i)
  const blocks = roleAt.map((at, b) => ({
    sender: at - 1,
    role: at,
    textStart: at + 1,
    textEnd: (roleAt[b + 1] ?? r + 1) - 1,
    host: is(f, 'otherRole', at),
  }))
  if (blocks.some((b, i) => b.textStart >= b.textEnd || (i > 0 && (marker(b.sender) || role(b.sender)))))
    return unverified(f.layout, 'multiple_messages')
  const last = blocks[blocks.length - 1],
    allHost = blocks.every(b => b.host)
  // Each block carries at most one provider translation notice, with text on both sides of it.
  const noticeAt = new Map<number, number>()
  for (const [b, block] of blocks.entries()) {
    const found: number[] = []
    for (let i = block.textStart; i < block.textEnd; i++) if (any('translation', i)) found.push(i)
    if (found.length > 1 || (found.length === 1 && !is(f, 'translation', found[0])))
      return unverified(f.layout, 'translation_ambiguous')
    if (found.length === 1 && (found[0] === block.textStart || found[0] === block.textEnd - 1))
      return unverified(f.layout, 'translation_incomplete')
    if (found.length === 1) noticeAt.set(b, found[0])
  }
  // The latest guest message is the trailing run of guest blocks. Earlier blocks (an older guest message or a
  // host reply) stay unclassified, so their text still reaches every safety check but never the guest view.
  let translatedFirst = false
  if (!allHost && !last.host) {
    const orders = new Set<boolean>()
    let runStart = blocks.length
    while (runStart > 0 && !blocks[runStart - 1].host) runStart--
    for (const [b, block] of blocks.entries()) {
      if (b < runStart) continue
      const t = noticeAt.get(b)
      const first =
        t !== undefined &&
        f.layout === 'airbnb_ja' &&
        japaneseTranslationFirst(
          lines.slice(block.textStart, t).join('\n'),
          lines.slice(t + 1, block.textEnd).join('\n'),
        )
      if (t !== undefined) orders.add(first)
      kinds[block.sender] = kinds[block.role] = 'sender'
      for (let i = block.textStart; i < block.textEnd; i++)
        kinds[i] =
          t === undefined ? 'guest' : i === t ? 'translation_notice' : i < t !== first ? 'guest' : 'translation'
    }
    if (orders.size > 1) return unverified(f.layout, 'translation_ambiguous')
    translatedFirst = orders.has(true)
  }
  kinds[r] = 'provider'
  if (is(f, 'hint', r + 1)) kinds[r + 1] = 'provider'
  const tailStart = r + 1 + +is(f, 'hint', r + 1)
  k = tailStart
  const take = (p: Pattern) => {
    if (is(f, p, k)) {
      kinds[k++] = 'reservation'
      return true
    }
    return false
  }
  // Observed Japanese HTML may concatenate the time and the next metadata
  // heading. Admit only this exact reservation position, never split guest text.
  const when = (next: 'checkout' | 'guests') => {
    take('weekday')
    if (!take('date')) return false
    const combined =
      f.layout === 'airbnb_ja' &&
      new RegExp('^\\d{1,2}:\\d{2}' + (next === 'checkout' ? 'チェックアウト' : 'ゲスト') + '$').test(compact[k] ?? '')
    if (combined) {
      kinds[k++] = 'reservation'
      return true
    }
    take('time')
    return take(next)
  }
  const isAddress = (j: number) =>
    f.layout === 'airbnb_ja'
      ? /^AirbnbIrelandUC,\d{1,4}HanoverQuay,Dublin\d{1,2},Ireland$/.test(compact[j] ?? '') ||
        (compact[j] === 'AirbnbIrelandUC' &&
          /^\d{1,4}HanoverQuay$/.test(compact[j + 1] ?? '') &&
          /^Dublin\d{1,2},Ireland$/.test(compact[j + 2] ?? ''))
      : ADDRESS.test(lines[j] ?? '')
  // The reservation details and footer below the Reply button, checked line by line against the known layout.
  // Returns the first thing that did not match, or null.
  const strictTail = (): 'reservation_unverified' | 'footer_unverified' | null => {
    const listing = k < n && !!lines[k] && !marker(k) && !role(k)
    if (listing) kinds[k++] = 'reservation'
    if (
      !listing ||
      !take('subtitle') ||
      !take('checkin') ||
      !when('checkout') ||
      !when('guests') ||
      !take('guestCount')
    )
      return 'reservation_unverified'
    let promo = 0
    for (; k < n; k++) {
      if (
        f.layout === 'airbnb_ja' &&
        compact[k] === 'AirbnbIrelandUC' &&
        /^\d{1,4}HanoverQuay$/.test(compact[k + 1] ?? '') &&
        /^Dublin\d{1,2},Ireland$/.test(compact[k + 2] ?? '')
      ) {
        kinds[k] = kinds[k + 1] = kinds[k + 2] = 'provider'
        k += 2
        continue
      }
      if (!f.footer.some(re => re.test(f.compact ? compact[k] : lines[k]))) {
        // The app promotion above the postal address changes wording (2026-11-04: a second Japanese version). It holds
        // no guest text, so a few short plain lines are tolerated when the postal address still follows them; the
        // address and everything after it must match exactly. Without this, one wording change silently stops the
        // notifications for every guest question.
        const plain = (lines[k] ?? '').length <= 40 && !/[?？@:/]/.test(lines[k] ?? '')
        let ahead = false
        for (let j = k + 1; j <= k + 4 && j < n && !ahead; j++) ahead = isAddress(j)
        if (promo >= 3 || !plain || !ahead) return 'footer_unverified'
        promo++
      }
      kinds[k] = 'provider'
    }
    return null
  }
  const tailProblem = strictTail()
  if (tailProblem) deferred.push(tailProblem)
  // A tail that does not match is read line by line instead: a known footer or address is still provider text, a
  // reservation line is reservation, and every other line stays unclassified, so the tripwire reads all of it.
  if (tailProblem) {
    for (let j = tailStart; j < n; j++) {
      const line = f.compact ? compact[j] : lines[j]
      const three =
        f.layout === 'airbnb_ja' &&
        compact[j] === 'AirbnbIrelandUC' &&
        /^\d{1,4}HanoverQuay$/.test(compact[j + 1] ?? '') &&
        /^Dublin\d{1,2},Ireland$/.test(compact[j + 2] ?? '')
      if (three) {
        kinds[j] = kinds[j + 1] = kinds[j + 2] = 'provider'
        j += 2
      } else if (f.footer.some(re => re.test(line)) || isAddress(j)) kinds[j] = 'provider'
      else if (
        (
          ['title', 'subtitle', 'checkin', 'checkout', 'guests', 'weekday', 'date', 'time', 'guestCount'] as Pattern[]
        ).some(p => is(f, p, j))
      )
        kinds[j] = 'reservation'
      else kinds[j] = 'unclassified'
    }
  }
  // A fully checked host layout is explained to a person, never automated or discarded.
  // It stays one unclassified block, retaining the complete text for all safety checks. A host notice or a digest
  // that ends with the host's word is only recognized when the whole template matched, so a problem noted above
  // is reported instead: nothing is suppressed on a layout that was not fully read.
  if (allHost) return unverified(f.layout, deferred[0] ?? 'host_notification')
  // The digest ends with a host message: the conversation's latest word is the host's.
  if (last.host) return unverified(f.layout, deferred[0] ?? 'host_replied_last')
  // The latest word is the guest's and the message region is exact: a changed hint, title, promotion, reservation
  // block or footer does not hold the guest's question back. That covers a changed wording, a few lines. A page of
  // text nobody recognizes outside the message (quoted history, a new section) is a changed layout, and it stays
  // held: the guest's view would no longer be the whole conversation.
  if (deferred.length) {
    let unreadLines = 0,
      unreadChars = 0
    kinds.forEach((kind, i) => {
      if (kind === 'unclassified' && (i < s || i > r)) {
        unreadLines++
        unreadChars += lines[i].length
      }
    })
    if (unreadLines > MAX_UNREAD_LINES || unreadChars > MAX_UNREAD_CHARS) return unverified(f.layout, deferred.at(-1)!)
  }
  tolerated.push(...deferred)
  const segments: NotificationStructure['segments'] = []
  kinds.forEach((kind, i) => {
    const last = segments.at(-1)
    if (last?.kind === kind) last.end = i + 1
    else segments.push({ kind, start: i, end: i + 1 })
  })
  return {
    version: STRUCTURE_VERSION,
    ...(translatedFirst ? { translationOrder: 'japanese_translation_first' as const } : {}),
    layout: f.layout,
    verified: true,
    issues: [],
    warnings: codes,
    lineCount: n,
    segments,
  }
}

// Observed Japanese notifications can put the Japanese rendering before the
// original. Four unique export TextContent matches confirmed this exact shape.
// Both blocks remain guest-controlled safety/retrieval input in either order.
function japaneseTranslationFirst(before: string, after: string): boolean {
  return (
    /[\u3040-\u30ff]/u.test(before) && !/[\u3040-\u30ff]/u.test(after) && (after.match(/\p{L}/gu)?.length ?? 0) >= 2
  )
}
export interface StructuredViews {
  verified: boolean
  automationReady: boolean
  issues: string[]
  tripwireText: string
  guestText: string
  translationText: string
  retrievalText: string
}
// Views are derived from the stored body and its stored structure. Without a verified
// structure for exactly this body, the whole body remains the safety input.
export function structuredViews(body: string, structure: unknown): StructuredViews {
  const lines = body.split('\n'),
    parsed = structure === undefined ? null : StructureSchema.safeParse(structure)
  if (!parsed?.success || parsed.data.lineCount !== lines.length || !parsed.data.verified)
    return {
      verified: false,
      automationReady: false,
      issues: !parsed
        ? ['structure_missing']
        : parsed.success
          ? parsed.data.verified
            ? ['structure_mismatch']
            : parsed.data.issues
          : ['structure_invalid'],
      tripwireText: body,
      guestText: '',
      translationText: '',
      retrievalText: '',
    }
  const s = parsed.data,
    pick = (keep: (kind: SegmentKind) => boolean) =>
      s.segments
        .filter(g => keep(g.kind))
        .flatMap(g => lines.slice(g.start, g.end))
        .join('\n')
  const guest = pick(kind => kind === 'guest'),
    translation = pick(kind => kind === 'translation')
  // Retained judgments used the previous interpretation. They need explicit
  // re-parsing before reuse, rather than silently changing their source language.
  if (s.layout === 'airbnb_ja' && !s.translationOrder && japaneseTranslationFirst(guest, translation))
    return {
      verified: false,
      automationReady: false,
      issues: ['translation_order_unconfirmed'],
      tripwireText: body,
      guestText: '',
      translationText: '',
      retrievalText: '',
    }
  return {
    verified: true,
    automationReady: s.warnings.length === 0,
    issues: [],
    // Only exact, verified provider boilerplate is outside the deterministic tripwire.
    tripwireText: pick(kind => kind !== 'provider' && kind !== 'translation_notice'),
    guestText: pick(kind => kind === 'guest'),
    translationText: pick(kind => kind === 'translation'),
    retrievalText: pick(kind => kind === 'guest' || kind === 'translation'),
  }
}

// Display-only recheck for older saved structures too. A diagnostic role is not a
// trusted speaker boundary, and never changes structuredViews or the stored judgment.
export function notificationReviewIssue(
  body: string,
  structure: unknown,
): 'host_notification' | 'mixed_speakers' | 'multiple_messages' | 'parser_warning' | 'unverified_layout' {
  const saved = StructureSchema.safeParse(structure),
    checked = structureNotification(body.split('\n'), saved.success ? saved.data.warnings : [])
  if (checked.issues.includes('host_notification')) return 'host_notification'
  if (checked.issues.includes('host_replied_last')) return 'mixed_speakers'
  if (checked.issues.includes('multiple_messages')) {
    // Display-only hint: role-like lines may have been typed by a guest. They never
    // establish trusted boundaries or prove a question has already been answered.
    const lines = body.split('\n').map(normalize),
      family = FAMILIES.find(f => lines.some(l => f.safety.test(f.compact ? l.replace(/ /g, '') : l)))
    if (family) {
      const normalized = family.compact ? lines.map(l => l.replace(/ /g, '')) : lines
      const start = normalized.findIndex(l => family.safety.test(l)),
        end = normalized.findIndex(l => family.reply.test(l))
      const region = normalized.slice(start + 1, end)
      if (region.some(l => family.guestRole.test(l)) && region.some(l => family.otherRole.test(l)))
        return 'mixed_speakers'
    }
    return 'multiple_messages'
  }
  return checked.warnings.length ? 'parser_warning' : 'unverified_layout'
}

// Delivery admission only. Several sender blocks or an unclassified earlier message made the exact
// message boundary uncertain, but the stored structure is otherwise verified and carries no other
// warning. It never relaxes automatic replies, drafts or the AI extraction boundary.
export function onlyBoundaryAmbiguity(structure: unknown): boolean {
  const saved = StructureSchema.safeParse(structure)
  return (
    saved.success &&
    saved.data.verified &&
    saved.data.warnings.length > 0 &&
    saved.data.warnings.every(w => w === 'message_boundary_ambiguous')
  )
}

// Parser warnings a host-side layout legitimately carries: it has no single guest message to bound.
const HOST_DIGEST_WARNINGS = ['message_boundary_ambiguous', 'thread_id_not_found', 'listing_id_not_found']
// Delivery admission only, never an AI/guest extraction boundary. A role word or
// a saved diagnostic alone proves nothing: revalidate the entire provider layout.
export function hostNotificationText(content: {
  body: string
  authenticated: boolean
  structure?: unknown
}): string | null {
  if (!content.authenticated) return null
  const saved = StructureSchema.safeParse(content.structure)
  if (!saved.success || saved.data.warnings.some(w => !HOST_DIGEST_WARNINGS.includes(w))) return null
  const lines = content.body.split('\n').map(normalize)
  const checked = structureNotification(lines, saved.data.warnings)
  if (checked.issues.length !== 1 || checked.issues[0] !== 'host_notification') return null
  const family = FAMILIES.find(f => f.layout === checked.layout)
  if (!family) return null
  const values = family.compact ? lines.map(l => l.replace(/ /g, '')) : lines
  const start = values.findIndex(l => family.safety.test(l)),
    end = values.findIndex(l => family.reply.test(l))
  const notice = family.translation
    ? values.findIndex((l, i) => i > start + 2 && i < end && family.translation!.test(l))
    : -1
  if (notice !== -1) {
    const before = lines.slice(start + 3, notice).join('\n'),
      after = lines.slice(notice + 1, end).join('\n')
    return (family.layout === 'airbnb_ja' && japaneseTranslationFirst(before, after) ? after : before).trim() || null
  }
  return (
    lines
      .slice(start + 3, end)
      .join('\n')
      .trim() || null
  )
}

// An authenticated Airbnb mail with no thread link at all cannot be a message notification: every one of them
// carries the Reply button's link to its conversation. Booking, cancellation, review and account mail has none.
// Mail with an ambiguous (several different) link is not covered and stays on the review path.
export function hasNoThreadLink(content: {
  authenticated: boolean
  structure?: unknown
  airbnbThreadUrl?: string
}): boolean {
  if (!content.authenticated || content.airbnbThreadUrl) return false
  const saved = StructureSchema.safeParse(content.structure)
  return saved.success && saved.data.warnings.includes('thread_id_not_found')
}

// A digest that ends with a host message. Returns the whole message region (host and guest blocks alike) so the
// caller can still apply its safety checks before leaving the conversation alone; null for anything else.
export function hostRepliedLastText(content: {
  body: string
  authenticated: boolean
  structure?: unknown
}): string | null {
  if (!content.authenticated) return null
  const saved = StructureSchema.safeParse(content.structure)
  if (!saved.success || saved.data.warnings.some(w => !HOST_DIGEST_WARNINGS.includes(w))) return null
  const lines = content.body.split('\n').map(normalize)
  const checked = structureNotification(lines, saved.data.warnings)
  if (checked.issues.length !== 1 || checked.issues[0] !== 'host_replied_last') return null
  const family = FAMILIES.find(f => f.layout === checked.layout)
  if (!family) return null
  const values = family.compact ? lines.map(l => l.replace(/ /g, '')) : lines
  const start = values.findIndex(l => family.safety.test(l)),
    end = values.findIndex(l => family.reply.test(l))
  return lines.slice(start + 1, end).join('\n')
}

// An authenticated Airbnb mail that shows no message layout at all and is not a reply thread. Every message
// notification carries the "always communicate through Airbnb" line and a subject starting with "RE:". Booking,
// cancellation, reminder, review and account mail has neither. Both signals must agree, so a changed wording of
// one of them never silences a guest's message: a "RE:" mail without the line, or a mail with the line and any
// subject, stays on the review path.
export function hasNoMessageLayout(content: { authenticated: boolean; body: string; subject?: string }): boolean {
  if (!content.authenticated || /^\s*re\s*[:：]/i.test(content.subject ?? '')) return false
  return !content.body.split('\n').some(raw => {
    const line = normalize(raw)
    return FAMILIES.some(f => f.safety.test(f.compact ? line.replace(/ /g, '') : line))
  })
}
