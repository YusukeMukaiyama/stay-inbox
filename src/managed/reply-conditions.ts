import { renderApproved } from './safety'
import type { Faq, Facts } from './types'
import type { StructuredViews } from './notification-structure'
// Conditional instructions cannot silently stand in for normal arrangements.
// All other conditions continue to require the explicit applicability judgment.
export function conditionNeedsCheck(faqs: Faq[], facts: Facts, views: StructuredViews): boolean {
  const conditional = faqs.filter(f =>
    /\bif\b|\bwhen\b|provided\s+(?:that|you|we|the)|場合|とき|際|のみ/i.test(renderApproved(f.template, facts) ?? ''),
  )
  if (!conditional.length) return false
  const text = views.guestText + '\n' + views.translationText
  return !conditional.every(
    f =>
      /^garbage_overflow_(?:en|ja)$/.test(f.id) &&
      /(?:bin|bins|trash|rubbish|garbage)[^.!?。！？\n]{0,35}(?:full|overflow)|(?:ゴミ|ごみ|ゴミ箱|ごみ箱)[^。！？\n]{0,15}(?:いっぱい|満杯)/i.test(
        text,
      ) &&
      !/not full|isn['’]?t full|aren['’]?t full|not overflowing|いっぱいでは|満杯では/i.test(text),
  )
}

// A source wholly scoped by an initial prerequisite is not a normal policy for
// guests who never established that prerequisite. Optional exceptions after a
// standing rule do not scope that earlier standing rule.
export function prerequisiteNeedsCheck(faqs: Faq[], facts: Facts, views: StructuredViews): boolean {
  const dependent = faqs.filter(f =>
    /^\s*(?:(?:if|when|provided)\b|[^。！？!?\n]{0,64}(?:場合|とき)(?:は|に|、))/i.test(
      renderApproved(f.template, facts) ?? '',
    ),
  )
  return dependent.length > 0 && conditionNeedsCheck(dependent, facts, views)
}
