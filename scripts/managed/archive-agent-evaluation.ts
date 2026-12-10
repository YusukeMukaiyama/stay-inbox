import { z } from 'zod'
import { validateGeneratedReply, type GeneratedReply } from './archive-generation'
import type { AssistanceState, AssistanceSource } from './archive-assistance'

export const AGENT_EVALUATION_VERSION = 'archive-agent-evaluation-v1'
export interface AgentCase {
  id: string
  guest_message: string
  previous_dialogue: AssistanceState['previous_dialogue']
  semantic_values?: Record<string, unknown>
  unreadable_attachments?: number
}
export interface AgentTask {
  property: string
  approved_sources: AssistanceSource[]
  cases: AgentCase[]
}
export interface AgentResult {
  id: string
  property: string
  reply: GeneratedReply
}
// A blank export or an attachment-only note does not establish "no request".
// Meaningful text can still be answered from approved facts without claiming
// to have seen the attachment. Do not block every textual FAQ for having one.
export function agentInputDisposition(c: AgentCase): 'generate' | 'manual_missing_text' | 'manual_media' {
  if (!c.guest_message.trim()) return 'manual_missing_text'
  if (
    (c.unreadable_attachments ?? 0) > 0 &&
    /^(?:FYI|see attached|please see attached|attached|photo|image|写真です|写真|画像|圖片|图片|参考|參考|\[(?:redacted|image|media)\])[\s.!！。]*$/iu.test(
      c.guest_message.trim(),
    )
  )
    return 'manual_media'
  return 'generate'
}
export function agentState(task: AgentTask, c: AgentCase): AssistanceState {
  return {
    guest_message: c.guest_message,
    previous_dialogue: c.previous_dialogue,
    semantic_values: c.semantic_values,
    approved_sources: task.approved_sources,
  }
}
export function validateAgentResults(task: AgentTask, raw: unknown): AgentResult[] {
  const rows = z.array(z.object({ id: z.string(), property: z.string(), reply: z.unknown() }).strict()).parse(raw)
  if (
    !task.cases.length ||
    new Set(task.cases.map(c => c.id)).size !== task.cases.length ||
    rows.length !== task.cases.length ||
    new Set(rows.map(r => r.id)).size !== rows.length
  )
    throw Error('agent_case_set_mismatch')
  return task.cases.map(c => {
    const row = rows.find(r => r.id === c.id)
    if (!row || row.property !== task.property) throw Error('agent_property_or_case_mismatch')
    return { id: row.id, property: row.property, reply: validateGeneratedReply(row.reply, agentState(task, c)) }
  })
}
const LOCAL_FIELDS = new Set([
  'address_ja',
  'address_en',
  'map_url_ja',
  'map_url_en',
  'nearby_guides_ja',
  'nearby_guides_en',
])
// The model sees approved field names, never their private values. Resolve only
// fields present in the cited FAQ, from this already-bound property's snapshot.
// The pre-render validator rejects generated URLs; this local step may insert
// the property's approved map URL without giving it to the author or reviewer.
export function renderAgentReplySlots(
  reply: GeneratedReply,
  sources: readonly AssistanceSource[],
  facts: Record<string, string>,
): GeneratedReply {
  const cited = new Set(reply.items.flatMap(i => i.sourceFaqIds)),
    allowed = new Set<string>()
  for (const source of sources.filter(s => cited.has(s.id)))
    for (const match of source.approved_answer.matchAll(/\[([a-z][a-z0-9_]+)\]/g))
      if (LOCAL_FIELDS.has(match[1])) allowed.add(match[1])
  const render = (value: unknown): unknown => {
    if (typeof value === 'string')
      return value.replace(/\[([a-z][a-z0-9_]*)\]/g, (_slot, key: string) => {
        if (!allowed.has(key) || !facts[key]?.trim() || /\[([a-z][a-z0-9_]*)\]/.test(facts[key]))
          throw Error('agent_local_field_unresolved')
        return facts[key]
      })
    if (Array.isArray(value)) return value.map(render)
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, render(v)]))
    return value
  }
  return render(reply) as GeneratedReply
}
const Verdict = z.enum(['pass', 'needs_revision', 'uncertain'])
export const AgentReview = z
  .object({
    id: z.string(),
    requestsJa: z.array(z.string().min(1)).min(1),
    coverage: z.enum(['complete', 'missing', 'uncertain']),
    missingRequestsJa: z.array(z.string()),
    facts: z.enum(['supported', 'unsupported', 'uncertain']),
    unsupportedClaimsJa: z.array(z.string()),
    conditions: z.enum(['correct', 'incorrect', 'uncertain']),
    language: z.enum(['appropriate', 'problematic', 'uncertain']),
    proposal: z.enum(['actionable', 'vague', 'not_needed', 'uncertain']),
    decisionsExplicit: z.boolean(),
    redundantContentJa: z.array(z.string()),
    verdict: Verdict,
    rationaleJa: z.string().min(1),
  })
  .strict()
export type AgentReview = z.infer<typeof AgentReview>
export function validateAgentReviews(ids: readonly string[], raw: unknown): AgentReview[] {
  const reviews = z.array(AgentReview).parse(raw)
  if (
    reviews.length !== ids.length ||
    new Set(ids).size !== ids.length ||
    new Set(reviews.map(r => r.id)).size !== reviews.length ||
    reviews.some(r => !ids.includes(r.id))
  )
    throw Error('agent_review_case_set_mismatch')
  for (const r of reviews) {
    const clear =
      r.coverage === 'complete' &&
      r.facts === 'supported' &&
      r.conditions === 'correct' &&
      r.language === 'appropriate' &&
      r.proposal !== 'vague' &&
      r.proposal !== 'uncertain' &&
      r.decisionsExplicit &&
      !r.missingRequestsJa.length &&
      !r.unsupportedClaimsJa.length &&
      !r.redundantContentJa.length
    if (r.verdict === 'pass' && !clear) throw Error('agent_review_inconsistent_pass')
  }
  return reviews
}
