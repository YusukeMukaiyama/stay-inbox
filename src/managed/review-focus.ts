import { DraftAssessmentSchema, DRAFT_THRESHOLDS, type DraftAssessment } from './draft-judgment'
import { db } from './db'
import { tripwireKinds, type ChoiceAnswer } from './safety'
import { structuredViews, notificationReviewIssue } from './notification-structure'
import type { Content, Inbox, ManagedEnv } from './types'
import type { ReviewFocusDto, UiCategory } from './ui-contracts'
import { pendingReplyFocus } from './pending-reply'

// Display only: names what an inquiry is about and what a person has to decide, from the
// answers a draft judgment already stored. It never changes a gate, a threshold, a question,
// a judgment version or what is saved, and it shows fixed labels only: no guest words,
// names or values reach a notification through it.
const TOPICS: Record<UiCategory, string> = {
  wifi: 'Wi-Fi',
  checkin: 'チェックイン',
  checkout: 'チェックアウト',
  parking: '駐車場',
  amenities: '設備・備品',
  directions: '道順・アクセス',
  house_rules: 'ハウスルール',
}
// In display order: urgent matters, money, the booking and the party, legal and rule
// exceptions, an instruction to the system, then what the approved answer leaves open.
const CHECKS = {
  emergency: '緊急対応が必要か確認',
  safety: '安全・防犯の確認が必要',
  lost_key: '鍵・入室の確認が必要',
  accident: '事故・けが・破損の確認が必要',
  refund: '返金可否の判断が必要',
  complaint: '苦情・不満への対応が必要',
  reservation_change: '日時・予約変更の判断が必要',
  guest_change: '人数・来訪者の判断が必要',
  legal: '法律・責任に関わる判断が必要',
  policy: '規約・ルールの例外の判断が必要',
  injection: '不審な指示が含まれていないか確認',
  other_request: 'FAQ以外の依頼あり',
  other_request_unclear: 'FAQ以外の依頼がないか確認',
  host_action: '手配・個別対応が必要',
  host_action_unclear: '手配・個別対応が必要か確認',
  coverage: 'FAQで答えきれない質問あり',
  coverage_unclear: '返信案で答えきれているか確認',
  reply_needed: '返信が必要か確認',
  host_notification: 'ホスト側の発言を含む通知です。ゲストに未回答の質問がないか元の会話を確認',
  mixed_speakers:
    'ゲストとホストの発言が混在する可能性があります。返信済みか、最新の未回答の質問がないか元の会話で確認',
  multiple_messages: '複数の発言が含まれる可能性があります。話者と最新の依頼を元の会話で確認',
  parser_warning: '本文の省略・解析上の警告があります。元メールの全文を確認',
  unverified_layout: 'ゲストの質問を安全に特定できません。元メールの全文を確認',
} as const
export type FocusCheck = keyof typeof CHECKS
const RISK_ORDER = [
  'emergency',
  'safety',
  'lost_key',
  'accident',
  'refund',
  'complaint',
  'reservation_change',
  'guest_change',
  'legal',
  'policy',
  'injection',
] as const
// Reasons decided by the stored answers, and a person's saved draft, which keeps them.
// Deterministic stops, failures, version changes and a person's FAQ choice keep their own
// wording: stored answers did not decide them.
const FOCUS_REASONS = new Set([
  'semantic_risk_or_uncertainty',
  'faq_unmatched',
  'routing_uncertain',
  'mixed_or_incomplete',
  'no_request_detected',
  'scope_uncertain',
  'low_confidence',
  'draft_only',
  'draft_ready',
  'faq_not_approved_for_auto',
  'release_gate_closed',
  'human_draft_saved',
])
// The same test as the draft judgment; a person is shown why a gate was not passed.
const sure = (a: ChoiceAnswer | undefined, expected: string, t: number = DRAFT_THRESHOLDS.check) =>
  !!a && a.choice === expected && a.confidence >= t && (a.probabilities[expected] ?? 0) >= t
export interface ReviewFocus {
  topic: UiCategory | null
  topicCertain: boolean
  checks: FocusCheck[]
}

// Only a current draft assessment counts. Older versions, send assessments and anything
// malformed show the existing reason instead.
export function storedDraftAssessment(json: string | null): DraftAssessment | null {
  if (!json) return null
  try {
    const parsed = DraftAssessmentSchema.safeParse(JSON.parse(json))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}
export function reviewFocus(reason: string, a: DraftAssessment | null, category: string | null): ReviewFocus | null {
  if (!a || !FOCUS_REASONS.has(reason)) return null
  const c = a.answers,
    found: FocusCheck[] = [],
    unsure: FocusCheck[] = []
  if (a.checked) {
    // A risk is named exactly when the draft judgment's risk gate does not pass it.
    const ruleAnswered =
      c.rule_scope.choice === 'answered' &&
      c.rule_scope.confidence >= DRAFT_THRESHOLDS.ruleScopeConfidence &&
      c.rule_scope.probabilities.answered >= DRAFT_THRESHOLDS.ruleScopeProbability
    for (const id of RISK_ORDER) {
      if (c[id].choice === 'present' || (id === 'policy' && c.rule_scope.choice === 'exception')) found.push(id)
      else if (!sure(c[id], 'absent') && !(id === 'policy' && c.policy.choice === 'absent' && ruleAnswered))
        unsure.push(id)
    }
    if (c.other_request.choice === 'present') found.push('other_request')
    else if (!sure(c.other_request, 'absent')) unsure.push('other_request_unclear')
    if (c.action.choice === 'intervention') found.push('host_action')
    else if (c.action.choice === 'no_request') found.push('reply_needed')
    else if (!sure(c.action, 'information')) unsure.push('host_action_unclear')
    const covered =
      c.coverage.choice === 'covered' &&
      c.coverage.confidence >= DRAFT_THRESHOLDS.coverageConfidence &&
      c.coverage.probabilities.covered >= DRAFT_THRESHOLDS.coverageProbability
    if (c.coverage.choice === 'missing') found.push('coverage')
    else if (!covered) unsure.push('coverage_unclear')
  }
  // The selected FAQ, or the most likely one when it was not confidently selected. No topic
  // is guessed when no FAQ is the most likely answer.
  const topic = a.faqId && category && Object.hasOwn(TOPICS, category) ? (category as UiCategory) : null
  return {
    topic,
    topicCertain: topic !== null && sure(c.faq, a.faqId!, DRAFT_THRESHOLDS.routing),
    checks: [...found, ...unsure],
  }
}
export function reviewFocusText(focus: ReviewFocus | null): ReviewFocusDto | null {
  if (!focus || (!focus.topic && !focus.checks.length)) return null
  return {
    topic: focus.topic ? TOPICS[focus.topic] + 'についての問い合わせ' + (focus.topicCertain ? '' : '（推定）') : null,
    checks: focus.checks.map(id => CHECKS[id]),
  }
}
export type FaqCategoryLookup = (propertyId: string, revision: number, faqId: string) => Promise<string | null>
// One read per judged FAQ version and request. FAQ versions are immutable.
export function faqCategoryLookup(env: ManagedEnv, tenantId: string): FaqCategoryLookup {
  const versions = new Map<string, Promise<Map<string, string>>>()
  return async (propertyId, revision, faqId) => {
    const key = JSON.stringify([propertyId, revision])
    if (!versions.has(key))
      versions.set(
        key,
        db(env)
          .prepare(
            'SELECT faq_id,category FROM faq_versions WHERE tenant_id=? AND property_id=? AND revision=? LIMIT 201',
          )
          .bind(tenantId, propertyId, revision)
          .all<{ faq_id: string; category: string }>()
          .then(rows => new Map(rows.results.map(r => [r.faq_id, r.category]))),
      )
    return (await versions.get(key)!).get(faqId) ?? null
  }
}
export async function inboxFocus(
  item: Pick<Inbox, 'reason' | 'decision_json' | 'property_id' | 'faq_revision'>,
  lookup: FaqCategoryLookup,
  content?: Pick<Content, 'body' | 'structure'> &
    Partial<Pick<Content, 'draftSource' | 'pendingReply' | 'faqResolution'>>,
): Promise<ReviewFocusDto | null> {
  if (content?.faqResolution) {
    const kind = content.faqResolution.kind
    return kind === 'faq'
      ? null
      : {
          topic: null,
          checks: [
            kind === 'partial'
              ? 'FAQで分かる部分は返信案に反映済み。残りの質問への回答・可否を判断'
              : kind === 'missing'
                ? 'FAQに回答なし。画面に示した質問への回答・可否を判断'
                : 'FAQの照合が不確実。画面の質問と物件情報を確認',
          ],
        }
  }
  if (content?.draftSource === 'provisional' && content.pendingReply) {
    const pending = pendingReplyFocus(content.pendingReply),
      original = await inboxFocus(item, lookup, { body: content.body, structure: content.structure })
    return { topic: pending.topic, checks: [...new Set([...(original?.checks ?? []), ...pending.checks])] }
  }
  // A deterministic stop is explained by the kinds of words it reacted to, read from the same
  // stored text the tripwire judged. Without that text, or when no kind is found (a message
  // stopped by an older tripwire), its own reason stays the only explanation.
  if (item.reason === 'injection_tripwire') return { topic: null, checks: [CHECKS.injection] }
  if (item.reason === 'mail_context_ambiguous' && content)
    return { topic: null, checks: [CHECKS[notificationReviewIssue(content.body, content.structure)]] }
  if (item.reason === 'danger_tripwire') {
    const kinds = content ? tripwireKinds(structuredViews(content.body, content.structure).tripwireText) : []
    return kinds.length ? { topic: null, checks: kinds.map(kind => CHECKS[kind]) } : null
  }
  const a = FOCUS_REASONS.has(item.reason) ? storedDraftAssessment(item.decision_json) : null
  if (!a) return null
  // The topic is a convenience: when it cannot be read, the points to decide are still shown.
  const category =
    a.faqId && item.property_id && item.faq_revision !== null
      ? await lookup(item.property_id, item.faq_revision, a.faqId).catch(() => null)
      : null
  return reviewFocusText(reviewFocus(item.reason, a, category))
}
