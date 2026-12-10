import type { ParsedEmail, GuestMessage, ReservationContext } from './mail-types'

/**
 * Airbnb の新着メッセージ通知メール（template: MESSAGING_NEW_MESSAGE_EMAIL_DIGEST）を解析する。
 *
 * 解析対象は HTML パートを優先する。理由:
 *  - text/plain は配送経路（Gmail の転送など）で表現が変わりうる
 *  - HTML は Airbnb 側のテンプレートそのものなので構造が安定している
 *
 * 実サンプル（2026-07 受信・英語ロケール）で構造を確認済み。
 * 日本語ロケールは2026-10の受信通知でも確認し、匿名化した回帰例で検証する。
 */

interface Markers {
  safety: RegExp
  replyLink: RegExp
  respondHint: RegExp
  checkin: RegExp
  checkout: RegExp
  guests: RegExp
  hostedBy: RegExp
  weekday: RegExp
  date: RegExp
  time: RegExp
  roles: RegExp
}

const EN_MARKERS: Markers = {
  safety: /always communicate through Airbnb/i,
  replyLink: /^Reply$/i,
  respondHint: /You can also respond by replying directly to this email/i,
  checkin: /^Check-?in$/i,
  checkout: /^Check-?out$/i,
  guests: /^Guests$/i,
  hostedBy: /hosted by\s+(.+)$/i,
  weekday: /^(Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)$/i,
  date: /^[A-Z][a-z]+\s+\d{1,2},\s*\d{4}$/,
  time: /^\d{1,2}:\d{2}\s*(AM|PM)$/i,
  roles: /^(Booker|Guest|Host|Co-?host|Primary guest)$/i,
}

/** 2026-10の受信通知で「通して」「こちらのメールに直接ご返信」を確認。 */
const JA_MARKERS: Markers = {
  safety: /Airbnb\s*を通(?:じ|し)て/,
  replyLink: /^返信$/,
  respondHint: /^(?:このメールに直接返信|こちらのメールに直接ご返信)/,
  checkin: /^チェックイン$/,
  checkout: /^チェックアウト$/,
  guests: /^ゲスト(人数)?$/,
  hostedBy: /ホスト[:：]\s*(.+)$/,
  weekday: /^(日|月|火|水|木|金|土)曜日$/,
  date: /^\d{4}年\d{1,2}月\d{1,2}日$/,
  time: /^\d{1,2}:\d{2}$/,
  roles: /^(予約者|ゲスト|ホスト|共同ホスト)$/,
}

/** HTML を可視テキストの行配列に落とす。DOM パーサ不要で Workers 上でも動く。 */
export function htmlToLines(html: string): string[] {
  let t = html
  t = t.replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
  t = t.replace(/<br\s*\/?>/gi, '\n')
  t = t.replace(/<\/(td|tr|div|p|h[1-6]|table|li)>/gi, '\n')
  t = t.replace(/<[^>]+>/g, ' ')
  t = decodeEntities(t)
  return t
    .split('\n')
    .map(l => l.replace(/\s+/g, ' ').trim())
    .filter(l => l.length > 0)
}

function decodeEntities(s: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    mdash: '—',
    ndash: '–',
    hellip: '…',
    lsquo: '‘',
    rsquo: '’',
    ldquo: '“',
    rdquo: '”',
  }
  return s
    .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] ?? m)
}

function pickMarkers(lines: string[]): Markers {
  const joined = lines.slice(0, 40).join('\n')
  // The provider's safety notice decides the language. A guest's English
  // "check-in" inside a Japanese notification must not switch the markers.
  if (EN_MARKERS.safety.test(joined)) return EN_MARKERS
  if (JA_MARKERS.safety.test(joined)) return JA_MARKERS
  if (/Check-?in/i.test(joined)) return EN_MARKERS
  if (/チェックイン/.test(joined)) return JA_MARKERS
  return EN_MARKERS
}

function findIndex(lines: string[], re: RegExp, from = 0): number {
  for (let i = from; i < lines.length; i++) if (re.test(lines[i])) return i
  return -1
}

/**
 * [名前][役割][本文...] のブロック群を切り出す。
 * DIGEST（1通に複数メッセージ）を想定して配列で返す。
 */
function extractMessages(lines: string[], start: number, end: number, m: Markers): GuestMessage[] {
  const boundaries: number[] = []
  for (let i = start; i < end - 1; i++) {
    if (m.roles.test(lines[i + 1])) boundaries.push(i)
  }
  if (boundaries.length === 0) {
    // 役割ラベルが無いレイアウト。先頭を名前とみなして残りを本文にする
    const name = lines[start] ?? ''
    const body = lines
      .slice(start + 1, end)
      .join('\n')
      .trim()
    return body ? [{ senderName: name, senderRole: '', body }] : []
  }
  const out: GuestMessage[] = []
  for (let b = 0; b < boundaries.length; b++) {
    const nameIdx = boundaries[b]
    const bodyStart = nameIdx + 2
    const bodyEnd = b + 1 < boundaries.length ? boundaries[b + 1] : end
    const body = lines.slice(bodyStart, bodyEnd).join('\n').trim()
    out.push({
      senderName: lines[nameIdx] ?? '',
      senderRole: lines[nameIdx + 1] ?? '',
      body,
    })
  }
  return out
}

function extractDateBlock(
  lines: string[],
  markerIdx: number,
  m: Markers,
): { weekday: string | null; date: string | null; time: string | null } {
  const res = { weekday: null as string | null, date: null as string | null, time: null as string | null }
  if (markerIdx < 0) return res
  for (let i = markerIdx + 1; i < Math.min(markerIdx + 6, lines.length); i++) {
    const l = lines[i]
    if (res.weekday === null && m.weekday.test(l)) {
      res.weekday = l
      continue
    }
    if (res.date === null && m.date.test(l)) {
      res.date = l
      continue
    }
    if (res.time === null && m.time.test(l)) {
      res.time = l
      continue
    }
    if (res.date && res.time) break
  }
  return res
}

export interface RawEmail {
  html?: string | null
  text?: string | null
  headers?: Record<string, string | undefined>
}

export function parseAirbnbEmail(
  raw: RawEmail,
  options: { strict?: boolean } = {},
): ParsedEmail & { reviewText?: string; contextText?: string } {
  const warnings: string[] = []
  const source = raw.html && raw.html.trim().length > 0 ? raw.html : (raw.text ?? '')
  if (!raw.html) warnings.push('html_part_missing_fell_back_to_text')

  const lines =
    raw.html && raw.html.trim()
      ? htmlToLines(raw.html)
      : (raw.text ?? '')
          .split('\n')
          .map(l => l.replace(/\s+/g, ' ').trim())
          .filter(Boolean)

  const m = pickMarkers(lines)

  // --- ID 類は URL から直接取る。レイアウト変更に強い ---
  const threadId = source.match(/hosting\/thread\/(\d+)/)?.[1] ?? null
  const listingId = source.match(/\/rooms\/(\d+)/)?.[1] ?? null
  if (!threadId) warnings.push('thread_id_not_found')
  if (!listingId) warnings.push('listing_id_not_found')

  // --- メッセージ本文の範囲を確定 ---
  const safetyIdx = findIndex(lines, m.safety)
  let endIdx = findIndex(lines, m.replyLink, safetyIdx + 1)
  if (endIdx < 0) endIdx = findIndex(lines, m.respondHint, safetyIdx + 1)
  if (endIdx < 0) endIdx = lines.length

  let messages: GuestMessage[] = []
  if (safetyIdx >= 0) {
    messages = extractMessages(lines, safetyIdx + 1, endIdx, m)
  } else {
    warnings.push('safety_marker_not_found')
  }
  if (messages.length === 0) warnings.push('message_body_not_found')

  // Layout words are guest-controlled too. Managed automation must not mistake a
  // quoted Reply/Host line for a trusted boundary and discard the rest of a request.
  let reviewText: string | undefined
  if (options.strict) {
    const families = [EN_MARKERS, JA_MARKERS]
    const positions = (key: 'safety' | 'replyLink' | 'respondHint' | 'roles') =>
      lines.flatMap((line, index) => (families.some(f => f[key].test(line)) ? [index] : []))
    const safety = positions('safety'),
      replies = positions('replyLink'),
      hints = positions('respondHint')
    const usedFamilies = families.filter(f =>
      lines.some(line => f.safety.test(line) || f.replyLink.test(line) || f.respondHint.test(line)),
    )
    const ambiguous =
      safety.length !== 1 ||
      replies.length > 1 ||
      hints.length > 1 ||
      usedFamilies.length !== 1 ||
      (replies.length === 0 && hints.length === 0) ||
      [...replies, ...hints].some(index => index <= safetyIdx) ||
      (replies.length === 1 && hints.length === 1 && hints[0] !== replies[0] + 1) ||
      positions('roles').filter(index => index > safetyIdx && index < endIdx).length !== 1 ||
      messages.length !== 1 ||
      !/^(guest|booker|primary guest|ゲスト|予約者)$/i.test(messages[0]?.senderRole ?? '')
    if (ambiguous) {
      warnings.push('message_boundary_ambiguous')
      // Keep the full visible notification for human review and danger tripwires.
      // The caller bounds/encrypts it; none of it is used for an automatic answer.
      reviewText = lines.join('\n')
    }
  }

  // --- リスティング名・ホスト名 ---
  const hostedIdx = findIndex(lines, m.hostedBy)
  const hostName = hostedIdx >= 0 ? (lines[hostedIdx].match(m.hostedBy)?.[1]?.trim() ?? null) : null
  const listingName = hostedIdx > 0 ? lines[hostedIdx - 1] : null

  // --- 予約コンテキスト ---
  const ciIdx = findIndex(lines, m.checkin)
  const coIdx = findIndex(lines, m.checkout, ciIdx >= 0 ? ciIdx + 1 : 0)
  const ci = extractDateBlock(lines, ciIdx, m)
  const co = extractDateBlock(lines, coIdx, m)
  const gIdx = findIndex(lines, m.guests, coIdx >= 0 ? coIdx + 1 : 0)
  const guests = gIdx >= 0 ? (lines[gIdx + 1] ?? null) : null

  const reservation: ReservationContext = {
    checkinDate: ci.date,
    checkinWeekday: ci.weekday,
    checkinTime: ci.time,
    checkoutDate: co.date,
    checkoutWeekday: co.weekday,
    checkoutTime: co.time,
    guests,
  }
  if (!reservation.checkinDate) warnings.push('checkin_not_found')

  return {
    threadId,
    listingId,
    listingName,
    hostName,
    messages,
    reservation,
    messageId: raw.headers?.['message-id'] ?? null,
    from: raw.headers?.['from'] ?? null,
    subject: raw.headers?.['subject'] ?? null,
    warnings,
    ...(reviewText !== undefined ? { reviewText } : {}),
    // Automation judges all visible notification text, even in an unknown layout.
    // A guessed guest/host/footer boundary must never remove part of a request.
    ...(options.strict ? { contextText: lines.join('\n') } : {}),
  }
}

/**
 * 差出人ヘッダからメールアドレス部分だけを取り出す。
 * `Airbnb <express@airbnb.com>` → `express@airbnb.com`
 *
 * `<>` があれば必ずその中を採る。表示名は差出人が自由に書けるので、
 * `"express@airbnb.com" <x@evil.example>` のような偽装を弾くために必要。
 */
function addressOf(from: string): string | null {
  const angled = from.match(/<([^>]*)>/)
  const addr = (angled ? angled[1] : from).trim().toLowerCase()
  return addr || null
}

/**
 * 差出人が Airbnb の通知メールかどうか。
 *
 * **ドメインの完全一致で判定する。** 以前は文字列に `airbnb.com` が含まれるかを
 * 見ていたため、攻撃者が取得できる `airbnb.com.evil.example` が素通りしていた。
 *
 * Gmail APIから本人の受信箱にあるrawメールを取得した後に判定する。
 * Pub/Sub入口ではGoogle OIDCも検証するが、差出人は引き続き完全一致で絞る。
 */
export function isAirbnbNotification(from: string | null | undefined): boolean {
  if (!from) return false
  const addr = addressOf(from)
  if (!addr) return false
  // `a@b@c` のような形は最後の @ の右側が実際の宛先ドメイン
  const at = addr.lastIndexOf('@')
  if (at < 0) return false
  const domain = addr.slice(at + 1)
  return domain === 'airbnb.com' || domain.endsWith('.airbnb.com')
}

/* ------------------------------------------------------------------ */
/* Gmail の転送確認メール                                              */
/* ------------------------------------------------------------------ */

/**
 * Gmail に「転送先アドレスを追加」すると、Google が確認コード入りのメールを
 * 転送先（＝この Worker）へ送ってくる。本人はそのコードを Gmail の設定画面に
 * 入力する必要があるが、転送先はこちらのドメインなので本人には見えない。
 *
 * ここを拾って本人の LINE に流すことで、「設定する前に開発者へ連絡してください」
 * という段取りを丸ごと消せる。
 */
export function isForwardingConfirmation(from: string | null | undefined): boolean {
  if (!from) return false
  // ここも同様に完全一致で見る。緩いと、第三者が送ったメールを
  // 「転送確認コード」として運営者のLINEに流し込めてしまう
  return addressOf(from) === 'forwarding-noreply@google.com'
}

export interface ForwardingConfirmation {
  code: string | null
  url: string | null
}

/**
 * 確認コードと確認URLを取り出す。
 * 文面は言語・時期で変わるため、ラベル依存を最小にして
 * 「9桁前後の数字」と「確認URLの形」の両方から拾う。
 */
export function parseForwardingConfirmation(body: string): ForwardingConfirmation {
  const url = body.match(/https:\/\/mail\.google\.com\/mail\/[^\s"'<>）)]+/i)?.[0] ?? null

  // ラベル付きが取れれば最優先（"確認コード: 123456789" / "Confirmation code: 123456789"）
  const labelled = body.match(/(?:確認コード|認証コード|confirmation\s+code)\s*[:：]?\s*([0-9]{6,12})/i)?.[1]
  // ラベルが無い文面向けの保険。電話番号や日付を拾わないよう桁数で絞る
  const bare = body.match(/(?<![0-9])([0-9]{9})(?![0-9])/)?.[1]

  return { code: labelled ?? bare ?? null, url }
}
