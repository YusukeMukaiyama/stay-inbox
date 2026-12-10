import { it, expect } from 'vitest'
import { Script } from 'node:vm'
import { archiveReviewHtml, type ArchiveReviewCase } from '../scripts/managed/archive-review'
it('treats hostile conversation text as inert data and emits a valid local-only client', () => {
  const row: ArchiveReviewCase = {
    id: 'test',
    split: 'development',
    property: '物件',
    question: '</script><script>globalThis.compromised=true</script>',
    prior: [],
    kind: 'provisional_draft',
    draft: '確認します。',
    expected: 'provisional',
    language: 'ja',
    topics: [],
    sources: [],
    notes: [],
  }
  const html = archiveReviewHtml([row], 'source-hash')
  expect(html).not.toContain(row.question)
  expect(html).toContain("connect-src 'none'")
  const scripts = [...html.matchAll(/<script(?: [^>]*)?>([\s\S]*?)<\/script>/g)]
  expect(scripts).toHaveLength(2)
  expect(JSON.parse(scripts[0][1]).cases[0].question).toBe(row.question)
  expect(() => new Script(scripts[1][1])).not.toThrow()
})
