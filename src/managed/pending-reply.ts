import { originalLanguage, type DraftAssessment } from './draft-judgment'
import { deterministicUrgent, instructionTripwire, tripwireKinds } from './safety'
import { legacyPendingReply, legacyPendingReplyFocus } from './pending-reply-legacy'
import { pendingReplyV2, pendingReplyV2Focus } from './pending-reply-v2'
import { PROPOSALS, type ProposalTopic, type Proposal } from './proposal-replies'
import { explicitGuestChange } from './guest-change-signal'
import type { StructuredViews } from './notification-structure'
import type { Content } from './types'
import type { ReviewFocusDto } from './ui-contracts'
type PendingReply = NonNullable<Content['pendingReply']>
const ELIGIBLE = new Set([
  'danger_tripwire',
  'wifi_service_issue',
  'facts_unconfirmed',
  'template_values_missing',
  'faq_unmatched',
  'routing_uncertain',
  'scope_uncertain',
  'mixed_or_incomplete',
  'semantic_risk_or_uncertainty',
])
const IMMEDIATE = ['emergency', 'safety', 'lost_key', 'accident', 'legal'] as const
const proposals: Record<ProposalTopic, Proposal> = {
  ...PROPOSALS,
  bed_joining: {
    ja: 'ベッドの連結・配置',
    en: 'joining or moving beds',
    pattern:
      /(?:join|combin|push|put|move)[^.!?\n]{0,60}beds?|beds?[^.!?\n]{0,60}(?:join|combin|together)|ベッド.{0,20}(?:連結|くっつ|つな|繋|合わせ|寄せ)/i,
    checks: [
      'ベッドを移動・連結できるかと対応可能な配置を確認',
      '許可・設備の可否と、誰がいつ作業するかを分けて確認',
      '人数・寝具割り当てをベッド台数だけで承認しない',
    ],
    reply: {
      ja: 'ベッドを移動・連結できるかと、可能な配置を確認します。ご自身で動かしてよいか、こちらで準備が必要かも分けて確認し、対応できる方法をご案内します。',
      en: 'I will check whether the beds can be moved or joined and which layout is possible. I will also confirm whether guests may move them or whether preparation by our team is needed, then explain what can be arranged.',
    },
  },
}
// Courtesy invitations in closing lines are not guest requests. Remove only whole
// sentences; safety always examines the untouched full input before this step.
function requestText(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(
      /(?:必要(?:な|のある)場合は|何か(?:必要|ありましたら|あれば)|ご不明な点が(?:ございましたら|あれば))[^。！？\n]*(?:お問い合わせ|ご連絡)[^。！？\n]*(?:[。！\n]|$)/g,
      '',
    )
    .replace(
      /(?:please )?(?:feel free|do not hesitate|don't hesitate) to (?:contact|message|reach out)[^.!?\n]*(?:[.!\n]|$)/g,
      '',
    )
    .replace(/(?:どうぞ|引き続き|何卒|今後とも)?よろしくお願いいたします[。!\s]*/g, '')
    .replace(/(?:have a (?:great|good|nice) (?:day|week|stay)|素敵な一週間をお過ごしください)[.!。\s]*/g, '')
    .trim()
}
export function pendingReply(
  views: StructuredViews,
  reason: string,
  a: DraftAssessment | null = null,
  version: PendingReply['version'] = 'pending-reply-v3',
  sources: readonly { id: string; answer: string }[] = [],
): { draft: string; metadata: PendingReply } | null {
  if (version === 'pending-reply-v1') return legacyPendingReply(views, reason, a)
  if (version === 'pending-reply-v2') return pendingReplyV2(views, reason, a, version, sources)
  if (
    !ELIGIBLE.has(reason) ||
    !views.verified ||
    !views.automationReady ||
    !views.guestText.trim() ||
    views.guestText.length + views.translationText.length > 4000
  )
    return null
  if (
    instructionTripwire(views.tripwireText) ||
    deterministicUrgent(views.tripwireText) ||
    tripwireKinds(views.tripwireText).some(k => IMMEDIATE.some(id => id === k))
  )
    return null
  if (
    a?.checked &&
    (IMMEDIATE.some(id => a.answers[id].choice !== 'absent') ||
      a.answers.injection.choice !== 'absent' ||
      a.answers.action.choice === 'no_request')
  )
    return null
  const language = originalLanguage(views.guestText)
  if (language === 'other') return null
  if (/^「[^「」]+」に.+がつきました[。!]?$/u.test(views.guestText.trim())) return null
  if (/^[^\n:：]{1,60}[:：]/i.test(views.guestText.trim())) return null
  const guest = requestText(views.guestText),
    text = guest + '\n' + requestText(views.translationText)
  const partyChange = explicitGuestChange(guest)
  if (
    !partyChange &&
    !/[?？]|\b(?:can|could|what|where|when|how|need|request|refund|complain|dirty|unclean)\b|\bplease\s+(?:check|confirm|send|help|provide|dispose|remove|join|combine|push|move)|\b(?:cannot|can't|not working)\b|(?:ですか|ますか|でしょうか|教え|ください|お願い|ほしい|欲しい|(?:確認|利用|相談|変更|預け|処分|チェックイン)したい|困|不具合|使えません|開けません|接続できません|つながら|繋がら|返金|払い戻|清掃不備)/i.test(
      guest,
    )
  )
    return null
  const topics = (Object.keys(proposals) as ProposalTopic[]).filter(id => proposals[id].pattern?.test(text))
  if (partyChange && !topics.includes('guest_change')) topics.push('guest_change')
  const remove = (...ids: ProposalTopic[]) =>
    ids.forEach(id => {
      const index = topics.indexOf(id)
      if (index >= 0) topics.splice(index, 1)
    })
  if (topics.includes('luggage_storage') && !/(?:drop|stor|leave|keep|hold|預か|預け|置[いくけ]|保管)/i.test(text))
    remove('luggage_storage')
  if (topics.includes('luggage_help') && !/(?:drop|stor|leave|預か|預け|保管)/i.test(text)) remove('luggage_storage')
  if (topics.includes('luggage_storage')) {
    if (!/通常|standard|normal|what time/i.test(text)) remove('checkin')
    if (!/道順|どう行|how to get|directions/i.test(text)) remove('directions')
  }
  if (topics.includes('early_checkin') && !/通常|standard|normal/i.test(text)) remove('checkin')
  if (topics.includes('late_checkout')) remove('checkout')
  if (topics.includes('cot_linen') || topics.includes('hair_dryer')) {
    const otherEquipment = text.replace(
      /ベビーベッド|マットレスプロテクター|シーツ|リネン|ヘアドライヤー|hair\s*dryer|cot|crib|mattress protector|sheets?|linen/gi,
      '',
    )
    if (!PROPOSALS.amenities.pattern!.test(otherEquipment)) remove('amenities')
  }
  // Keep independent equipment questions. A bed-layout request alone should not
  // append the unrelated generic inventory check in addition to its own checks.
  if (
    topics.includes('bed_joining') &&
    !/how many|number of|bed sizes|何台|台数|サイズ|towels?|linen|sheets?|dryer|cot|crib|amenit|equipment|washer|washing|netflix|設備|備品|タオル|シーツ|ベビーベッド|洗濯|乾燥/i.test(
      text,
    )
  )
    remove('amenities')
  if (topics.includes('walking_route')) remove('directions')
  if (topics.includes('waste_collection')) remove('house_rules')
  if (!topics.length) topics.push('other')
  if (
    sources.length > 5 ||
    new Set(sources.map(s => s.id)).size !== sources.length ||
    sources.some(s => !s.answer.trim())
  )
    return null
  const metadata: PendingReply = {
    version: 'pending-reply-v3',
    topics,
    ...(sources.length ? { sourceFaqIds: sources.map(s => s.id) } : {}),
  }
  const draft =
    (language === 'ja' ? 'お問い合わせありがとうございます。' : 'Thank you for your message.') +
    '\n\n' +
    (sources.length ? sources.map(s => s.answer).join('\n\n') + '\n\n' : '') +
    topics.map(id => proposals[id].reply[language]).join('\n\n')
  // Never silently clip away a question or its qualifying language.
  if (draft.length > 4000) return null
  return { draft, metadata }
}
export function pendingReplyFocus(metadata: PendingReply): ReviewFocusDto {
  if (metadata.version === 'pending-reply-v1') return legacyPendingReplyFocus(metadata)
  if (metadata.version === 'pending-reply-v2') return pendingReplyV2Focus(metadata)
  return {
    topic: metadata.topics.map(id => proposals[id].ja).join('・') + 'について（提案付き仮案）',
    checks: [
      ...new Set(metadata.topics.flatMap(id => proposals[id].checks)),
      '対応候補を含む仮案です。未確認の事実・可否を確認してから使ってください。質問への回答は未完了です',
    ],
  }
}
