import { StructureSchema } from './notification-structure'
import type { Content } from './types'

export const MODEL_PRIVACY_VERSION = 'beta-egress-v2'
export function privateNames(content: Content, propertyName?: string): string[] {
  const s = StructureSchema.safeParse(content.structure),
    lines = content.body.split('\n')
  const names =
    s.success && s.data.verified && s.data.lineCount === lines.length
      ? s.data.segments.filter(s => s.kind === 'sender').flatMap(s => lines.slice(s.start, s.end))
      : []
  return [
    ...new Set(
      [...names, propertyName ?? '']
        .map(s => s.trim())
        .filter(
          s =>
            s.length >= 2 &&
            s.length <= 120 &&
            !/^(?:Guest|Booker|Primary guest|Host|Co-host|ゲスト|予約者|ホスト|共同ホスト)$/i.test(s),
        ),
    ),
  ].slice(0, 20)
}
// Deterministic minimization, not a claim of complete named-entity removal.
// The original inquiry remains unchanged for tripwires, decisions and display.
export function minimizeModelText(text: string, names: readonly string[]): string {
  let out = text
  for (const name of names) {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    out = out.replace(new RegExp('(?<![\\p{L}\\p{N}])' + escaped + '(?![\\p{L}\\p{N}])', 'giu'), '[person-or-property]')
  }
  return out
    .replace(/https?:\/\/[^\s<>"\u3000「」『』。、！？]+|www\.[^\s<>"\u3000「」『』。、！？]+/gi, '[url]')
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/(?<!\w)\+?\d[\d ()-]{7,}\d(?!\w)/g, '[phone-or-id]')
    .replace(
      /((?:\b(?:pin|passcode|password|reservation\s+(?:id|number|code)|booking\s+(?:id|number|code)|passport\s+number)|暗証番号|予約番号|パスワード|護照號碼|예약번호)\s*(?:is\b|は|[:：=#])\s*)[A-Za-z0-9_-]{3,}/giu,
      '$1[private]',
    )
    .replace(/((?:\bpin\b|暗証番号|予約番号)\s+)\d{4,}/giu, '$1[private]')
    .replace(
      /\b\d{1,5}\s+(?:[A-Z][A-Za-z'-]*\s+){0,5}(?:Street|Road|Avenue|Lane|Drive|Boulevard|St\.?|Rd\.?)\b/gu,
      '[address]',
    )
    .replace(/(?:大阪府|大阪市|東京都|京都府|京都市)[^\s、。！？\n]{0,60}\d[^\s、。！？\n]{0,25}/gu, '[address]')
}
// Minimizes every string of a JSON value except identifiers. Each string is handled on its own, so a request
// built from parts minimizes to the same bytes as its parts minimized separately: planners measure with this.
export function minimizeModelValue<T>(value: T, names: readonly string[]): T {
  const visit = (value: unknown): unknown =>
    typeof value === 'string'
      ? minimizeModelText(value, names)
      : Array.isArray(value)
        ? value.map(visit)
        : value && typeof value === 'object'
          ? Object.fromEntries(
              Object.entries(value).map(([key, value]) => [
                key,
                ['id', 'model', 'version'].includes(key) ? value : visit(value),
              ]),
            )
          : value
  return visit(value) as T
}
export function minimizeModelRequest(body: string, names: readonly string[]): string {
  return JSON.stringify(minimizeModelValue(JSON.parse(body) as unknown, names))
}
