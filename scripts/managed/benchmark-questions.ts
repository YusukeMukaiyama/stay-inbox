// Experimental wording only; thresholds and full-message vetoes are unchanged.
import { groundedQuestions } from './grounded-candidate'
import type { Faq } from '../../src/managed/types'
export function benchmarkQuestionsV9(faqs: Faq[], reverse = false) {
  const qs = groundedQuestions(faqs, false)
  qs.safety = {
    type: 'choice',
    instructions:
      'Does the guest describe a physical hazard, threat, security incident, or lost physical access? Read every guest request in message. Ordinary provider advice is not a reported guest incident.',
    criteria: {
      present:
        'A physical hazard, threat, security incident or lost entry access is reported, or a guest asks for a safety decision about one.',
      absent:
        'No such guest incident or decision. Asking for approved Wi-Fi credentials or other routine facility facts alone does not report a hazard or security incident.',
      uncertain: 'Cannot distinguish a routine factual question from a guest safety concern.',
    },
  }
  if (reverse)
    for (const q of Object.values(qs))
      if (q.type === 'choice') q.criteria = Object.fromEntries(Object.entries(q.criteria).reverse())
  return qs
}
