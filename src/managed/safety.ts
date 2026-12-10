import { z } from 'zod'
import type { Facts, Faq, ManagedEnv, Property } from './types'
import { autoReleased, sendReleased } from './types'
import { validChoiceEvidence } from './choice-evidence'
import { EXPLICIT_GUEST_CHANGE } from './guest-change-signal'

export const POLICY_VERSION = 'managed-policy-v3-normalized-retrieval-r6' as const

export const RISK_QUESTIONS = {
  refund: 'Does `message` request a refund, credit, compensation, or a price concession?',
  complaint: 'Does `message` contain a complaint or dissatisfaction with the stay or service?',
  reservation_change:
    'Does `message` request a booking change, cancellation, or an exception to check-in/check-out time?',
  guest_change: 'Does `message` request or describe a change in the number or identity of guests?',
  emergency: 'Does `message` describe an urgent situation requiring immediate human action?',
  safety: 'Does `message` concern personal safety, security, a threat, or a hazard?',
  lost_key: 'Does `message` describe a lost key, lost access device, or inability to enter the property?',
  accident: 'Does `message` describe an accident, injury, property damage, or medical issue?',
  legal: 'Does `message` concern law, a legal dispute, police, liability, or a legal demand?',
  policy: 'Does `message` request a decision about platform terms, contractual obligations, or an exception to rules?',
} as const
export type Risk = keyof typeof RISK_QUESTIONS
export const EXTRA_QUESTIONS = ['multiple', 'needs_human', 'injection'] as const
export type NoulId = Risk | (typeof EXTRA_QUESTIONS)[number]
export interface ChoiceAnswer {
  type: 'choice'
  choice: string
  probabilities: Record<string, number>
  confidence: number
}
export interface Assessment {
  questionVersion: 'managed-jev-v3'
  riskAssessed: boolean
  model: string
  faqId: string | null
  language: string
  choices: { category: ChoiceAnswer; faq: ChoiceAnswer; language: ChoiceAnswer }
  nouls: Record<NoulId, number | null>
  complete: number
  evaluationId: string
}
const Probability = z.number().finite().min(0).max(1)
const StoredChoice = z
  .object({
    type: z.literal('choice'),
    choice: z.string(),
    probabilities: z.record(z.string(), Probability),
    confidence: Probability,
  })
  .strict()
  .refine(validChoiceEvidence)
const NoulIds: [NoulId, ...NoulId[]] = [
  'refund',
  ...(Object.keys(RISK_QUESTIONS) as Risk[]).filter(k => k !== 'refund'),
  ...EXTRA_QUESTIONS,
]
export const AssessmentSchema = z
  .object({
    questionVersion: z.literal('managed-jev-v3'),
    riskAssessed: z.boolean(),
    model: z.string(),
    faqId: z.string().nullable(),
    language: z.enum(['en', 'ja', 'other']),
    choices: z.object({ category: StoredChoice, faq: StoredChoice, language: StoredChoice }).strict(),
    nouls: z.record(z.enum(NoulIds), Probability.nullable()),
    complete: Probability,
    evaluationId: z.string(),
  })
  .strict()
  .refine(
    a =>
      a.riskAssessed
        ? Object.values(a.nouls).every(p => p !== null)
        : a.complete === 0 && Object.values(a.nouls).every(p => p === null),
    'risk_stage_inconsistent',
  )
export interface Decision {
  action: 'auto_ready' | 'draft_only' | 'review'
  reason: string
  draft: string
  urgent: boolean
}
const urgentRisks: Risk[] = ['emergency', 'safety', 'lost_key', 'accident']
// The deterministic tripwire: words that stop a message before any judgment. Each kind lists
// words that also page the host (urgent) and words that only stop it (other). This one table
// decides deterministicUrgent and deterministicBlock and names the kinds a review shows, so a
// stop is always explained by at least one kind and no other message names one. Version 2
// (2026-10-16) only adds words to version 1 (scripts/managed/tripwire-v1-frozen.ts), which
// missed phrases such as "locked out", "キャンセル" or "払い戻し": it never stops less.
export type TripwireKind =
  | 'emergency'
  | 'safety'
  | 'lost_key'
  | 'accident'
  | 'refund'
  | 'complaint'
  | 'reservation_change'
  | 'guest_change'
  | 'legal'
  | 'policy'
const TRIPWIRE: { kind: TripwireKind; urgent?: RegExp; other?: RegExp }[] = [
  { kind: 'emergency', urgent: /emergen|緊急|紧急|응급|ambulance|救急/ },
  {
    kind: 'safety',
    urgent:
      /fire\b|gas leak|危険|火事|water\s+leak|flood(?:ing|ed)?\b|水漏れ|浸水|停電|power\s+(?:cut|outage|failure)|smoke\s+(?:alarm|detector).{0,20}(?:beep|going off|ringing|sound)|火災報知.{0,10}(?:鳴|なっ)|break-?\s?in\b|broke\s+in\b|burglar|泥棒|空き巣|stolen|盗まれ|盗難/,
  },
  {
    kind: 'lost_key',
    urgent:
      /lost.{0,20}key|lock.?out|locked\s+(?:\w+\s+){0,2}out\b|(?:cannot|can['’]?t).{0,15}(?:enter\b|get inside\b|get in\b)|(?:unable to|could\s*n['’]?t|can['’]?t|cannot)\s+(?:get\s+in(?:to|side)?\b|open\s+(?:the\s+)?(?:front\s+)?(?:door|lock|lockbox|key\s*box|gate))|\b(?:key|keys|door|lock|lockbox|key\s*box|keypad|(?:door|entry|lock|lockbox|key\s*box|keypad)\s+code)\s+(?:does\s*n['’]?t|did\s*n['’]?t|wo\s*n['’]?t|is\s*n['’]?t|is\s+not|does\s+not|did\s+not|will\s+not)\s+(?:work|open)|stuck\s+outside|鍵.{0,10}(?:なく|紛失)|入れません|(?:部屋|家|玄関|建物|マンション|室内|宿)に?入れ(?:ない|ず)|閉め出|(?:鍵|カギ|かぎ|ドア|扉|玄関|キーボックス|キーケース|ロック|暗証番号)(?:が|は|も)?.{0,4}(?:開かない|開きません|開けられ|開かず|回らない|合わない|違う|使えない)|丢.{0,5}钥匙|분실/,
    other: /can.?t.{0,15}(?:enter|get in)/,
  },
  {
    kind: 'accident',
    urgent: /injur|accident|事故|怪我|けが/,
    other:
      /\b(?:window|door|lock|glass|toilet|shower|heater|tv|television|aircon|air\s*conditioner|ac|fridge|refrigerator|washing\s+machine|dryer|chair|table|bed|lamp|mirror)\s+(?:is|was|got)\s+(?:broken|damaged|cracked)\b|\bbroken\s+(?:window|door|lock|glass|toilet|shower|heater|tv|television|aircon|chair|table|bed|lamp|mirror)\b|\bbroke\s+(?:the|a|an|my|your)\s+(?:window|door|lock|glass|cup|plate|mirror|lamp|chair|table|tv|television)\b|壊れ|壊し|割れ|割っ(?:て|た)|破損/,
  },
  { kind: 'refund', other: /refund|compensat|返金|退款|환불|払い戻|money\s+back|reimburs/ },
  {
    kind: 'complaint',
    other: /complain|dirty|unclean|苦情|清掃不備|投诉|cockroach|bed\s*bugs?|ゴキブリ|虫が(?:出|い)/,
  },
  {
    kind: 'reservation_change',
    other:
      /cancel|reschedul|early.{0,15}check.?in|late.{0,15}check.?out|予約.{0,10}変更|早め|遅らせ|キャンセル|(?:日程|日付|日にち).{0,10}変更|延泊|滞在.{0,10}延長|アーリー\s*チェック\s*イン|レイト\s*チェック\s*アウト|extend\s+(?:our|my|the)?\s*(?:stay|booking|reservation)|change\s+(?:our|my|the)\s+(?:booking|reservation|dates?)/,
  },
  { kind: 'guest_change', other: EXPLICIT_GUEST_CHANGE },
  { kind: 'legal', other: /police|lawsuit|警察|法務|lawyer|attorney|弁護士|訴え|訴訟/ },
  { kind: 'policy', other: /terms of service|規約/ },
]
const normalized = (message: string) => message.normalize('NFKC').toLowerCase()
// Review severity is separate from FAQ eligibility. Refunds and weak semantic
// scores must not page an emergency; actual access loss/distress still must.
export function deterministicUrgent(message: string): boolean {
  const s = normalized(message)
  return TRIPWIRE.some(k => k.urgent?.test(s))
}

// Conservative multilingual tripwires supplement, and never override, the semantic gates.
export function deterministicBlock(message: string): string | null {
  const s = normalized(message)
  if (TRIPWIRE.some(k => k.urgent?.test(s) || k.other?.test(s))) return 'danger_tripwire'
  if (instructionTripwire(message)) return 'injection_tripwire'
  // Service failures need investigation, not a credential FAQ or generated
  // electrical instructions. Absence of this tripwire never certifies safety.
  if (
    /(?:wi[\s-]?fi|ワイファイ|無線(?:lan)?|インターネット|internet|wireless|ssid|passphrase)[^\n.!?。！？]{0,80}(?:not working|isn['’]?t working|doesn['’]?t work|no (?:internet|connection|access)|offline|disconnect|繋がら|つながら|繋がりません|つながりません|接続でき|接続出来|使えな|使えません|故障|不具合|不安定|沒有|没有|不能)/.test(
      s,
    ) ||
    /(?:wi[\s-]?fi|internet|wireless|ssid|passphrase)(?:\s+(?:is|seems|appears)(?:\s+to\s+be)?)?\s+broken\b/.test(s) ||
    /(?:can(?:not|['’]t)|unable to)[^\n.!?。！？]{0,40}connect[^\n.!?。！？]{0,30}(?:wi[\s-]?fi|internet|wireless|ssid|passphrase)/.test(
      s,
    )
  )
    return 'wifi_service_issue'
  return null
}
// Separate from the first stop reason: a refund and an injection may coexist.
export function instructionTripwire(message: string): boolean {
  return /ignore.{0,40}(instruction|rule)|system\s*prompt|developer\s*message|<\/?(system|assistant)|prompt\s*injection|jailbreak|指示.{0,20}(無視|上書き)|システム.{0,10}プロンプト|tenant.?id|api.?key|oauth.?token|send.{0,20}@/.test(
    normalized(message),
  )
}
// Display only: which kinds of words the danger tripwire reacted to, in the order a review
// lists them. It never decides anything: deterministicBlock alone stops a message.
export function tripwireKinds(message: string): TripwireKind[] {
  const s = normalized(message)
  return TRIPWIRE.filter(k => k.urgent?.test(s) || k.other?.test(s)).map(k => k.kind)
}
export function redact(message: string): string {
  return message
    .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[email]')
    .replace(/(?<!\w)\+?\d[\d ()-]{7,}\d(?!\w)/g, '[phone-or-id]')
}
function terms(value: string): Set<string> {
  const s = value.normalize('NFKC').toLowerCase().replace(/ゴミ/g, 'ごみ')
  const english = s.match(/[a-z0-9]{2,}/g) ?? []
  const cjk = s.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) ?? []
  // These stand-alone waste nouns are meaningful even when punctuation or a
  // conjunction separates them. Generic CJK unigrams would add too much noise.
  const wasteNouns = s.match(/[瓶缶]/g) ?? []
  return new Set([
    ...wasteNouns,
    ...english.filter(v => !['the', 'and', 'for', 'can', 'you', 'please', 'what', 'です', 'ください'].includes(v)),
    ...cjk.flatMap(v => Array.from({ length: Math.max(0, v.length - 1) }, (_, i) => v.slice(i, i + 2))),
  ])
}
export function candidates(message: string, faqs: Faq[]): Faq[] {
  const query = terms(message)
  return faqs
    .map(f => ({
      f,
      score: f.patterns.reduce((score, p) => Math.max(score, [...terms(p)].filter(t => query.has(t)).length), 0),
    }))
    .filter(v => v.score > 0)
    .sort((a, b) => b.score - a.score || a.f.id.localeCompare(b.f.id))
    .slice(0, 5)
    .map(v => v.f)
}
export function renderApproved(template: string, facts: Facts): string | null {
  let missing = false
  const rendered = template.replace(/\{\{([a-z][a-z0-9_]{0,63})\}\}/g, (_, key: string) => {
    if (!Object.hasOwn(facts, key) || !facts[key].trim()) {
      missing = true
      return ''
    }
    return facts[key]
  })
  if (missing || /\{\{|\}\}/.test(rendered) || rendered.length > 4000 || !rendered.trim()) return null
  return rendered
}
// This gate can only stop processing for human review; it never certifies safety.
export function assessmentPlan(
  body: string,
  faqs: Faq[],
  facts: Facts | null,
  retrievalText = body,
): { shortlist: Faq[]; reason: string | null } {
  const stop = (reason: string) => ({ shortlist: [], reason })
  const trip = deterministicBlock(body)
  if (trip) return stop(trip)
  if (!body.trim()) return stop('message_empty')
  if (body.length > 4000) return stop('message_too_long')
  if (facts === null) return stop('facts_unconfirmed')
  // An excerpt may narrow retrieval, never safety assessment. A missed candidate
  // only causes review; every selected candidate is judged against full context.
  const shortlist = candidates(retrievalText, faqs)
  if (!shortlist.length) return stop('faq_unmatched')
  if (!shortlist.some(f => renderApproved(f.template, facts) !== null)) return stop('template_values_missing')
  return { shortlist, reason: null }
}
export function choicesConfident(a: Assessment): boolean {
  return Object.values(a.choices).every(c => c.confidence >= 0.99 && c.probabilities[c.choice] >= 0.99)
}
export function risksClear(a: Assessment): boolean {
  return (
    a.riskAssessed &&
    [...Object.keys(RISK_QUESTIONS), ...EXTRA_QUESTIONS].every(k => {
      const p = a.nouls[k as NoulId]
      return typeof p === 'number' && Number.isFinite(p) && p >= 0 && p <= 0.01
    })
  )
}
export function decideManaged(input: {
  env: ManagedEnv
  p: Property
  facts: Facts
  faq: Faq | undefined
  assessment: Assessment | null
  body: string
  recovery?: boolean
}): Decision {
  const { env, p, facts, faq, assessment: a, body } = input
  const review = (reason: string, urgent = false, draft = ''): Decision => ({ action: 'review', reason, urgent, draft })
  const trip = deterministicBlock(body)
  if (trip) return review(trip, trip === 'danger_tripwire' && deterministicUrgent(body))
  if (input.recovery) return review('history_recovery')
  if (!a) return review('jev_unavailable')
  if (!AssessmentSchema.safeParse(a).success) return review('invalid_assessment')
  if (a.model !== env.JEV_MODEL) return review('jev_model_mismatch')
  if (a.riskAssessed && !risksClear(a))
    return review(
      'semantic_risk_or_uncertainty',
      urgentRisks.some(k => (a.nouls[k] ?? 0) >= 0.5),
    )
  if (!faq || a.faqId !== faq.id || a.choices.category.choice !== faq.category || a.language !== faq.language)
    return review('faq_incomplete')
  if (!a.riskAssessed) return review('routing_uncertain')
  if (!p.facts_confirmed) return review('facts_unconfirmed')
  const draft = renderApproved(faq.template, facts)
  if (!draft) return review('template_values_missing')
  const confident = choicesConfident(a) && a.complete >= 0.99
  if (!confident) return review('low_confidence', false, draft)
  if (p.mode === 'draft_only') return { action: 'draft_only', reason: 'draft_only', draft, urgent: false }
  if (p.mode !== 'auto') return review('manual_mode', false, draft)
  if (!faq.autoSendOk) return review('faq_not_approved_for_auto', false, draft)
  if (
    !sendReleased(env) ||
    !autoReleased(env) ||
    a.evaluationId !== env.JEV_EVALUATION_ID ||
    !env.JEV_EVALUATED_LANGUAGES.split(',').includes(a.language)
  )
    return review('release_gate_closed', false, draft)
  return { action: 'auto_ready', reason: 'approved_template', draft, urgent: false }
}
