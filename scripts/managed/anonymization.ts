// Local evaluation preparation only. This is deliberately not a universal PII
// detector: a reviewer must inspect every resulting full message before egress.
const contact = /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/giu
const url = /(?:https?:\/\/|www\.)[^\s<>）)]+/giu
const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
export function anonymizeForEvaluation(message: string, sensitiveValues: readonly string[]) {
  if (!message.trim() || message.length > 8000 || sensitiveValues.some(s => !s.trim()))
    throw new Error('anonymization_input_invalid')
  let text = message
  for (const value of [...new Set(sensitiveValues)].sort((a, b) => b.length - a.length)) {
    const latin = /^[\p{Script=Latin}\p{Nd} .’'()-]+$/u.test(value)
    const pattern = latin
      ? '(?<![\\p{Script=Latin}\\p{Nd}])' + escape(value) + '(?![\\p{Script=Latin}\\p{Nd}])'
      : escape(value)
    text = text.replace(new RegExp(pattern, 'giu'), '[redacted]')
  }
  text = text
    .replace(contact, '[email]')
    .replace(url, '[url]')
    .replace(
      /((?:confirmation\s*code|booking\s*(?:id|code|reference)|確認コード|予約番号)\s*[:：]\s*)[A-Z\d-]+/giu,
      '$1[identifier]',
    )
    .replace(/\b(?=[A-Z\d]{6,}\b)(?=[A-Z\d]*[A-Z])(?=[A-Z\d]*\d)[A-Z\d]+\b/g, '[identifier]')
    .replace(/\p{Nd}+(?:[.,:/-]\p{Nd}+)*/gu, '[number]')
  return { text, reviewed: false as const }
}
export function approveAnonymousCase(text: string, review: { reviewed: boolean; reviewedText: string }): string {
  if (!review.reviewed || review.reviewedText !== text) throw new Error('privacy_review_required')
  if (/@|https?:\/\/|www\.|\p{Nd}/iu.test(text) || /\b[A-Z\d]{8,}\b/u.test(text))
    throw new Error('privacy_residual_identifier')
  if (!text.trim() || text.length > 4000) throw new Error('privacy_context_invalid')
  return text
}
