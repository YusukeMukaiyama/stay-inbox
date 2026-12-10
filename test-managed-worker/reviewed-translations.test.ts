import { reset } from 'cloudflare:test'
import { beforeEach, afterEach, it, expect, vi } from 'vitest'
import { seed, ids, req } from './fixtures'
import { faqs, property } from '../src/managed/db'
import { renderFaqLanguage } from '../src/managed/faq-translations'
import { cfg } from './fixtures'
import type { Faq } from '../src/managed/types'
const f: Faq = {
  id: 'floor_en',
  language: 'en',
  category: 'amenities',
  patterns: ['Where is the dryer?'],
  template: 'The dryer is on floor {{floor}}.',
  autoSendOk: false,
  reviewedTranslations: {
    sourceTemplate: 'The dryer is on floor {{floor}}.',
    texts: { ko: '건조기는 {{floor}}층에 있습니다.' },
  },
}
beforeEach(() => seed('draft_only'))
afterEach(async () => {
  vi.unstubAllGlobals()
  await reset()
})
it('publishes approved translations in the same immutable revision and preserves earlier FAQs', async () => {
  const p = vi.fn(async () => {
    throw Error('no_external_calls')
  })
  vi.stubGlobal('fetch', p)
  expect(
    (
      await req('/api/properties/' + ids.property + '/faqs', 'PUT', {
        faqs: [f],
        approved: true,
        expectedConfigRevision: 1,
      })
    ).status,
  ).toBe(200)
  const current = await property(cfg, ids.tenant, ids.property),
    saved = await faqs(cfg, current)
  expect(saved).toEqual([f])
  expect(current.faq_revision).toBe(2)
  expect(renderFaqLanguage(saved[0], { floor: '2' }, 'ko')).toBe('건조기는 2층에 있습니다.')
  expect((await faqs(cfg, { ...current, faq_revision: 1 }))[0].id).toBe('wifi')
  expect(p).not.toHaveBeenCalled()
})
it('rejects stale source text, lost fact placeholders and foreign-tenant writes', async () => {
  for (const reviewedTranslations of [
    { ...f.reviewedTranslations!, sourceTemplate: 'Old answer' },
    { ...f.reviewedTranslations!, texts: { ko: '항상 5층입니다.' } },
  ]) {
    expect(
      (
        await req('/api/properties/' + ids.property + '/faqs', 'PUT', {
          faqs: [{ ...f, reviewedTranslations }],
          approved: true,
          expectedConfigRevision: 1,
        })
      ).status,
    ).toBe(400)
  }
  expect(
    (
      await req('/api/properties/' + ids.foreignProperty + '/faqs', 'PUT', {
        faqs: [f],
        approved: true,
        expectedConfigRevision: 1,
      })
    ).status,
  ).toBe(404)
  expect((await property(cfg, ids.tenant, ids.property)).faq_revision).toBe(1)
})
