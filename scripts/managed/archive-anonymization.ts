import { digest } from './airbnb-archive'

type SemanticValue =
  { kind: 'clock_time'; minutesAfterMidnight: number } | { kind: 'quantity'; value: number; unit: string }
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const letters = (n: number): string =>
  n < 26 ? String.fromCharCode(97 + n) : letters(Math.floor(n / 26) - 1) + letters(n % 26)
export function archiveAnonymizer(sensitiveValues: readonly string[]) {
  if (sensitiveValues.some(s => !s.trim())) throw Error('archive_privacy_dictionary_invalid')
  const values: Record<string, SemanticValue> = {},
    byValue = new Map<string, string>()
  const slot = (v: SemanticValue) => {
    const key = JSON.stringify(v),
      old = byValue.get(key)
    if (old) return '[' + old + ']'
    const id = (v.kind === 'clock_time' ? 'time_' : 'quantity_') + letters(byValue.size)
    byValue.set(key, id)
    values[id] = v
    return '[' + id + ']'
  }
  const redact = (input: string) => {
    if (input.length > 20000) throw Error('archive_privacy_input_too_large')
    let text = input
    // Supplied names, addresses, reservation identifiers and known credentials
    // are removed before protecting operational quantities.
    for (const value of [...new Set(sensitiveValues)].sort((a, b) => b.length - a.length)) {
      if (value.length === 1 && /[\u3400-\u9fff]/.test(value)) {
        text = text.replace(
          new RegExp('(^|[\\n\\s,，、])' + escape(value) + '(?=[\\s,，、。!！:：]|さん|様|さま)', 'gu'),
          '$1[redacted]',
        )
        continue
      }
      const latin = /^[\p{Script=Latin}\p{Nd} .’'()-]+$/u.test(value),
        pattern = latin
          ? "(?<![\\p{Script=Latin}\\p{Nd}’'])" + escape(value) + '(?![\\p{Script=Latin}\\p{Nd}])'
          : escape(value)
      text = text.replace(new RegExp(pattern, 'giu'), '[redacted]')
    }
    text = text
      .replace(/(?:https?:\/\/|www\.)[^\s<>）)]+/giu, '[url]')
      .replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu, '[email]')
      .replace(/(?<!\d)\+?\d[\d ()-]{7,}\d(?!\d)/gu, '[contact_or_date]')
      .replace(
        /((?:PIN(?:\s*code)?|(?:access|entry|keybox|security)\s*code|暗証番号|密码|密碼)\s*(?:(?:is|は|是|为|為)\s*)?[:：=]?\s*[【「"']?)\d{4,8}/giu,
        '$1[secret]',
      )
      .replace(
        /((?:confirmation\s*code|booking\s*(?:id|code|reference)|確認コード|予約番号)\s*[:：]\s*)[A-Z\d-]+/giu,
        '$1[identifier]',
      )
    text = text.replace(
      /(?<![\d:：])(\d{1,2})[:：](\d{2})\s*(a\.?m\.?|p\.?m\.?)?(?!\d)/giu,
      (_full: string, h: string, m: string, period: string | undefined) => {
        let hour = Number(h)
        const minute = Number(m)
        if (minute > 59 || hour > 23 || (period && (hour < 1 || hour > 12))) return '[invalid_time]'
        if (period) {
          hour %= 12
          if (/^p/i.test(period)) hour += 12
        }
        return slot({ kind: 'clock_time', minutesAfterMidnight: hour * 60 + minute })
      },
    )
    text = text.replace(
      /(?<![\d.])(\d{1,2})\.(\d{2})\s*(a\.?m\.?|p\.?m\.?)(?![A-Za-z\d])/giu,
      (_full: string, h: string, m: string, period: string) => {
        const hour = Number(h),
          minute = Number(m)
        if (hour < 1 || hour > 12 || minute > 59) return '[invalid_time]'
        return slot({
          kind: 'clock_time',
          minutesAfterMidnight: ((hour % 12) + (/^p/i.test(period) ? 12 : 0)) * 60 + minute,
        })
      },
    )
    text = text.replace(
      /(?<!\d)(\d{1,2})\s*(a\.?m\.?|p\.?m\.?)(?![A-Za-z\d])/giu,
      (_full: string, h: string, period: string) => {
        const hour = Number(h)
        if (hour < 1 || hour > 12) return '[invalid_time]'
        return slot({ kind: 'clock_time', minutesAfterMidnight: ((hour % 12) + (/^p/i.test(period) ? 12 : 0)) * 60 })
      },
    )
    // Bare CJK hour expressions retain their written hour and surrounding day
    // part. Do not silently decide that an ambiguous "4點" means 04:00 or 16:00.
    text = text
      .replace(
        /(?<![\d.])(\d{1,4}(?:\.\d{1,2})?)\s*(meters?|metres?|cm|m|米|公尺|メートル|センチ|guests?|people|persons?|adults?|children|beds?|minutes?|hours?|pax|名|人|台|枚|分|時間|厘米|公分|명|개|點|点|時|시|박)(?![A-Za-z\d])/giu,
        (_full: string, n: string, unit: string) =>
          slot({ kind: 'quantity', value: Number(n), unit: unit.toLowerCase() }),
      )
      .replace(
        /\ball\s+(\d{1,2})\s+of\s+us\b/giu,
        (_full: string, n: string) => 'all ' + slot({ kind: 'quantity', value: Number(n), unit: 'people' }) + ' of us',
      )
      .replace(/\b(?=[A-Z\d]{6,}\b)(?=[A-Z\d]*[A-Z])(?=[A-Z\d]*\d)[A-Z\d]+\b/g, '[identifier]')
      .replace(/\p{Nd}+(?:[.,:/-]\p{Nd}+)*/gu, '[number_redacted]')
    return text
  }
  return {
    redact,
    semanticValues: () => structuredClone(values),
    review: () => ({ reviewed: false as const, requiresFullTextReview: true as const }),
  }
}

export interface ArchiveAnonymousPayload {
  guestText: string
  priorDialogue: { role: 'host' | 'guest'; text: string }[]
  semanticValues: Record<string, SemanticValue>
}
export function archivePrivacyApproval(
  payload: ArchiveAnonymousPayload,
  review: { reviewed: boolean; payloadSha256: string },
) {
  if (
    Object.keys(payload).sort().join('|') !== 'guestText|priorDialogue|semanticValues' ||
    typeof payload.guestText !== 'string' ||
    payload.guestText.length > 4000 ||
    !Array.isArray(payload.priorDialogue) ||
    payload.priorDialogue.length > 8 ||
    JSON.stringify(payload).length > 20000 ||
    payload.priorDialogue.some(
      m =>
        Object.keys(m).sort().join('|') !== 'role|text' ||
        !['host', 'guest'].includes(m.role) ||
        typeof m.text !== 'string',
    )
  )
    throw Error('archive_privacy_payload_invalid')
  const hash = digest(JSON.stringify(payload))
  if (!review.reviewed || review.payloadSha256 !== hash) throw Error('archive_privacy_review_required')
  for (const text of [payload.guestText, ...payload.priorDialogue.map(m => m.text)])
    if (/@|https?:\/\/|www\.|\p{Nd}/iu.test(text)) throw Error('archive_privacy_residual_identifier')
  for (const [id, v] of Object.entries(payload.semanticValues)) {
    if (!/^(?:time|quantity)_[a-z]+$/.test(id)) throw Error('archive_privacy_semantic_key_invalid')
    if (v.kind === 'clock_time') {
      if (
        Object.keys(v).sort().join('|') !== 'kind|minutesAfterMidnight' ||
        !Number.isInteger(v.minutesAfterMidnight) ||
        v.minutesAfterMidnight < 0 ||
        v.minutesAfterMidnight >= 1440
      )
        throw Error('archive_privacy_semantic_value_invalid')
    } else if (v.kind === 'quantity') {
      const measurement = /^(meters?|metres?|cm|m|米|公尺|メートル|センチ|厘米|公分)$/.test(v.unit)
      if (
        Object.keys(v).sort().join('|') !== 'kind|unit|value' ||
        !Number.isFinite(v.value) ||
        v.value < 0 ||
        v.value > (measurement ? 10000 : 99) ||
        (!measurement &&
          (!Number.isInteger(v.value) ||
            !/^(guests?|people|persons?|adults?|children|beds?|minutes?|hours?|pax|名|人|台|枚|分|時間|명|개|點|点|時|시|박)$/.test(
              v.unit,
            )))
      )
        throw Error('archive_privacy_semantic_value_invalid')
    } else throw Error('archive_privacy_semantic_value_invalid')
  }
  return { payloadSha256: hash, reviewed: true as const }
}
