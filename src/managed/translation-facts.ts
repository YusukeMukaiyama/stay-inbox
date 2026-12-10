// What a translation of a Japanese reply must not change: times, numbers, whether something exists or is allowed,
// and whether it is free. The translation is translated back into Japanese without the original in sight, and this
// compares the two Japanese texts sentence by sentence. It is deliberately strict: when two wordings of the same fact
// compare as different, the translation is simply not shown, and the Japanese stands alone.

// A time is minutes since midnight plus the direction the sentence gives it ("from 16:00", "until 10:00"); words of the
// day (朝, 午後, 夜, ...) are read. A number is its value; the counter after it (名, 人, 枚, 台, ...) is not compared, a
// translator may change it.
// The number 1 is not compared. A translation says "one" as "a", "each", "per", "up to one" or "one each" as it pleases, and
// Japanese writes it as 1台ずつ, 1人1日, 1枚につき, 1台まで. Any other number that appears, disappears or changes is
// found, "最大2名" included. What goes unseen is a 1 that comes or goes.
const TOKEN =
  /(午前|午後|早朝|朝|昼|夕方|夕|夜|晩|深夜|AM|PM)?(?:\s*[のはに](?=\s*\d))?\s*(\d{1,2})\s*(?::\s*(\d{2})|時(?!間)(?:\s*(半)|\s*(\d{1,2})\s*分)?)|(\d+(?:\.\d+)?)|([一二三四五六七八九十百千万]+)(?=つ|名|人|枚|個|台|回|日|泊|分|時間|円|階|号|室|本|点|品|組|年|月|週|歳|%|パーセント)/giu
const FROM = /^\s*(?:(?:ちょうど|頃|ごろ|過ぎ)\s*)?(?:以降|以後|から|より後|の後|後に)/u
const UNTIL = /^\s*(?:(?:ちょうど|頃|ごろ)\s*)?(?:以前|までに|まで|より前|の前|前に|前)/u
const DIGIT: Record<string, number> = { 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 }
const UNIT: Record<string, number> = { 十: 10, 百: 100, 千: 1000 }
function kanjiNumber(s: string): number {
  let total = 0,
    section = 0,
    digit = 0
  for (const ch of s) {
    if (ch in DIGIT) digit = DIGIT[ch]
    else if (ch in UNIT) {
      section += (digit || 1) * UNIT[ch]
      digit = 0
    } else if (ch === '万') {
      total += (section + digit || 1) * 10000
      section = digit = 0
    }
  }
  return total + section + digit
}
const normalize = (text: string) => text.normalize('NFKC').replace(/(\d),(?=\d{3}\b)/g, '$1')

// A clock time with a direction ("from 16:00") and a number say what they say wherever the sentence puts them, so a
// translation may reorder them. A clock time without a direction ("breakfast at 7, dinner at 19") is told apart from
// another only by its place, so those keep their order.
export function numericFacts(text: string): { clock: string[]; pool: string[] } {
  const t = normalize(text)
  const clock: string[] = [],
    pool: string[] = []
  for (const m of t.matchAll(TOKEN)) {
    const after = t.slice((m.index ?? 0) + m[0].length)
    if (m[2] !== undefined) {
      let hour = Number(m[2])
      const word = m[1]?.toLowerCase()
      // 午後/夕方/夜/晩 mean the afternoon or night, 午前/朝/深夜 the morning; 夜12時 is midnight, 昼1時 is 13:00.
      if (word && /^(?:午後|pm|夕方|夕)$/.test(word) && hour < 12) hour += 12
      else if (word && /^(?:夜|晩)$/.test(word)) hour = hour === 12 ? 0 : hour < 12 ? hour + 12 : hour
      else if (word === '昼' && hour >= 1 && hour <= 5) hour += 12
      else if (word && /^(?:午前|am|朝|早朝|深夜)$/.test(word) && hour === 12) hour = 0
      const minute = m[3] !== undefined ? Number(m[3]) : m[4] ? 30 : m[5] !== undefined ? Number(m[5]) : 0
      // A back-translation may write "10:00時"; the stray 時 is not part of what follows.
      const rest = m[3] !== undefined ? after.replace(/^時/u, '') : after
      const direction = FROM.test(rest) ? ':from' : UNTIL.test(rest) ? ':until' : ''
      ;(direction ? pool : clock).push(`T${hour * 60 + minute}${direction}`)
    } else {
      const value = m[6] !== undefined ? Number(m[6]) : kanjiNumber(m[7])
      // See the note on the number 1 in the header: it is the one value that is not compared.
      if (value === 1) continue
      pool.push('N' + value)
    }
  }
  return { clock, pool: pool.sort() }
}

// "Not", "cannot", "no" and "please refrain" all count as one denial; a plain statement counts none.
// Adjectives that only end in ない (少ない, 危ない, ...) are not denials.
// "Must" is written with a double negation (しなければなりません) and is not a denial.
const MUST = /なければ(?:なりません|ならない|いけません|いけない)|なくては(?:いけません|いけない|なりません|ならない)/gu
const DENIAL =
  /ません|なければ|なかったら|未(?!成年)|(?<!少|危|つまら|くだら|申し訳|仕方|しょうが|心もと|もったい|せわし|だらし|切|情け|頼り|何気|あっけ)な(?:い|く)|不可|不能|できかね|お断り|ご遠慮|禁止|控え|NG|ダメ|だめ|無し|(?<![ぁ-ん])なし|不要/gu
const FREE_SOURCE =
  '追加料金(?:は)?(?:なし|無し|かかりません|不要|ありません)|料金(?:は)?(?:かかりません|不要|無料)|無料|無償|ただで|フリー'
const FREE = new RegExp(FREE_SOURCE, 'u')
const FREE_ALL = new RegExp(FREE_SOURCE, 'gu')
const PAID = /有料|別途料金|追加料金|料金(?:が|は)(?:発生|かかり)|課金/u
// "No extra charge" is a statement about the fee, not a denial, so it is taken out before denials are counted.
export function denialCount(text: string): number {
  return (normalize(text).replace(FREE_ALL, ' ').replace(MUST, ' ').match(DENIAL) ?? []).length
}
export function feeClass(text: string): '' | 'free' | 'paid' | 'both' {
  const t = normalize(text)
  const free = FREE.test(t),
    paid = PAID.test(t.replace(FREE_ALL, ' '))
  return free && paid ? 'both' : free ? 'free' : paid ? 'paid' : ''
}

export type FactKind = 'time_or_number' | 'denial' | 'fee'
export interface FactDifference {
  part: number
  kinds: FactKind[]
}
// Empty when every sentence says the same about times, numbers, denial and fee. A different number of sentences is
// reported as part -1: a translation that gained or lost a sentence cannot be compared.
export function compareFacts(original: string[], back: string[]): FactDifference[] {
  if (original.length !== back.length) return [{ part: -1, kinds: ['time_or_number', 'denial', 'fee'] }]
  return original.flatMap((text, part) => {
    const other = back[part]
    const kinds: FactKind[] = []
    const a = numericFacts(text),
      b = numericFacts(other)
    if (a.clock.join('|') !== b.clock.join('|') || a.pool.join('|') !== b.pool.join('|')) kinds.push('time_or_number')
    if (denialCount(text) !== denialCount(other)) kinds.push('denial')
    if (feeClass(text) !== feeClass(other)) kinds.push('fee')
    return kinds.length ? [{ part, kinds }] : []
  })
}
