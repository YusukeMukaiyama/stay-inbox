import type { Content } from './types'
import type { InquiryReadingDto } from './ui-contracts'
import { structuredViews } from './notification-structure'
import { originalLanguage } from './draft-judgment'
// Reuse Japanese text already in a verified notification. This does not summarize,
// generate a translation, decide a reply or send guest text to another service.
// A translation marker is a layout signal, not proof of authorship or accuracy.
export function inquiryReading(content: Pick<Content, 'body' | 'structure'>): InquiryReadingDto | null {
  const views = structuredViews(content.body, content.structure)
  if (!views.automationReady) return null
  if (originalLanguage(views.guestText) === 'ja') return { source: 'japanese_original', text: views.guestText }
  if (views.translationText && originalLanguage(views.translationText) === 'ja')
    return { source: 'provider_translation', text: views.translationText }
  return null
}
