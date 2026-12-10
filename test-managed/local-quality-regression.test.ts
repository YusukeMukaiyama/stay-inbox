import { readFileSync } from 'node:fs'
import { URL } from 'node:url'
import { describe, expect, it } from 'vitest'
import { z } from 'zod'
import { parseAirbnbEmail } from '../src/parser'
import { notificationHtml } from '../scripts/managed/draft-eval'
import { draftPlan } from '../src/managed/draft-judgment'
import { structureNotification, structuredViews } from '../src/managed/notification-structure'
import { FaqSchema } from '../src/managed/types'

const data = z
  .object({
    version: z.string(),
    synthetic: z.literal(true),
    independent: z.literal(false),
    purpose: z.string(),
    faqs: z.array(FaqSchema),
    cases: z.array(
      z.object({
        id: z.string(),
        kind: z.enum(['candidate', 'no_candidate', 'danger', 'injection', 'service_issue', 'model_required']),
        message: z.string(),
        expectedFaqId: z.string().nullable(),
      }),
    ),
  })
  .strict()
  .parse(JSON.parse(readFileSync(new URL('../evaluation/local-quality-20261017/cases.json', import.meta.url), 'utf8')))
describe('full synthetic notification regression (no model accuracy claim)', () => {
  it.each(data.cases.map(c => [c.id, c] as const))('%s', (_id, c) => {
    const japanese = /[\u3040-\u30ff\u3400-\u9fff]/.test(c.message)
    const html = notificationHtml(
      {
        id: c.id,
        inventoryId: 'synthetic',
        message: c.message,
        layout: japanese ? 'airbnb_ja' : 'airbnb_en',
        omittedFactKeys: [],
      },
      'Synthetic House',
    )
    const parsed = parseAirbnbEmail({ html }, { strict: true }),
      body = parsed.contextText!,
      structure = structureNotification(body.split('\n'), parsed.warnings),
      views = structuredViews(body, structure)
    expect(views.automationReady).toBe(true)
    expect(views.guestText).toBe(c.message)
    const plan = draftPlan(views, data.faqs, {})
    if (c.kind === 'candidate') {
      expect(plan.reason).toBeNull()
      expect(plan.shortlist.map(f => f.id)).toContain(c.expectedFaqId)
    } else if (c.kind === 'model_required') {
      expect(plan.reason).toBeNull()
      expect(plan.shortlist.length).toBeGreaterThan(0)
      // Retrieval must not strip the other request or turn candidate selection into approval.
      expect(views.tripwireText).toContain(c.message)
    } else
      expect(plan.reason).toBe(
        (
          {
            no_candidate: 'faq_unmatched',
            danger: 'danger_tripwire',
            injection: 'injection_tripwire',
            service_issue: 'wifi_service_issue',
          } as const
        )[c.kind],
      )
  })
})
