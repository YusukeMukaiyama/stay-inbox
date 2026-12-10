import { JEV_MESSAGE_CALL_LIMIT, JEV_REQUEST_LIMIT, type Question } from './jev'
import { minimizeModelValue } from './model-privacy'
import { fail } from './types'

export interface JevBatchOptions {
  privateNames?: readonly string[]
  maxGroups?: number
  limitCode?: string
}

export function planJevQuestionGroups(
  state: unknown,
  questions: Record<string, Question>,
  { privateNames, maxGroups = JEV_MESSAGE_CALL_LIMIT, limitCode = 'jev_analysis_limit' }: JevBatchOptions = {},
): Record<string, Question>[] {
  const entries = Object.entries(questions)
  if (!entries.length) return []
  const encoder = new TextEncoder()
  const length = (value: unknown) => encoder.encode(JSON.stringify(value)).length
  const asSent = <T>(value: T) => (privateNames ? minimizeModelValue(value, privateNames) : value)
  const request = { model: 'jev-1.13.0', state, questions: {} }
  const startBytes = length(request)
  const sentStartBytes = length(asSent(request))
  if (maxGroups < 1 || Math.max(startBytes, sentStartBytes) >= JEV_REQUEST_LIMIT) fail(limitCode, 503)
  const groups: Record<string, Question>[] = []
  let group: Record<string, Question> = {}
  let bytes = startBytes
  let sentBytes = sentStartBytes
  for (const [id, question] of entries) {
    // Both envelopes already contain the opening and closing question braces. Each extra entry adds its JSON and a comma.
    const entry = { [id]: question }
    const extra = length(entry) - 2
    const sentExtra = length(asSent(entry)) - 2
    if (startBytes + extra > JEV_REQUEST_LIMIT || sentStartBytes + sentExtra > JEV_REQUEST_LIMIT) fail(limitCode, 503)
    const comma = bytes === startBytes ? 0 : 1
    if (bytes + extra + comma > JEV_REQUEST_LIMIT || sentBytes + sentExtra + comma > JEV_REQUEST_LIMIT) {
      groups.push(group)
      if (groups.length >= maxGroups) fail(limitCode, 503)
      group = {}
      bytes = startBytes
      sentBytes = sentStartBytes
    } else {
      bytes += comma
      sentBytes += comma
    }
    group[id] = question
    bytes += extra
    sentBytes += sentExtra
  }
  groups.push(group)
  return groups
}
