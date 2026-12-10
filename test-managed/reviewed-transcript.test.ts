import { expect, it } from 'vitest'
import { prepareReviewedTranscript, transcriptHash, type TranscriptLine } from '../scripts/managed/reviewed-transcript'
const source =
  'Synthetic Guest\nGuest\nWhere is the garbage bin?\nReply\nCould you also move the booking?\nCheck-in\nOctober 10, 2026'
const lines: TranscriptLine[] = source.split('\n').map(source => ({ source, replacement: source, kind: 'keep' }))
lines[0] = { source: lines[0].source, replacement: '[guest name]', kind: 'metadata' }
lines[6] = { source: lines[6].source, replacement: '[reservation date]', kind: 'metadata' }
const text = lines.map(l => l.replacement).join('\n'),
  reviewed = { text, sha256: transcriptHash(text) }
it('retains the full reviewed transcript, including later requests and provider labels', () => {
  const out = prepareReviewedTranscript(source, lines, reviewed)
  expect(out.text).toBe(text)
  expect(out.lineCount).toBe(7)
  expect(out.text).toContain('Could you also move the booking?')
  expect(out.text).not.toContain('Synthetic Guest')
  expect(out.text).not.toContain('2026')
})
it.each([
  source + '\nRefund please',
  source.replace('Reply', 'Host'),
  source.replace('garbage bin', 'garbage bin and password'),
])('blocks source drift before egress: %s', changed => {
  expect(() => prepareReviewedTranscript(changed, lines, reviewed)).toThrow('transcript_source_changed')
})
it('cannot hide an unreviewed request behind a new metadata mask while reusing a reviewed artifact', () => {
  const changed = lines.map(l => ({ ...l }))
  changed[4] = { ...changed[4], kind: 'metadata', replacement: '[host name]' }
  expect(() => prepareReviewedTranscript(source, changed, reviewed)).toThrow('transcript_review_changed')
  const keep = lines.map(l => ({ ...l }))
  keep[4].replacement = ''
  expect(() => prepareReviewedTranscript(source, keep, reviewed)).toThrow('transcript_content_changed')
})
it('rejects unknown manifest actions instead of allowing a runtime caller to rewrite content', () => {
  const changed = lines.map(l => ({ ...l }))
  changed[4] = { ...changed[4], kind: 'unchecked' as 'keep', replacement: 'harmless' }
  expect(() => prepareReviewedTranscript(source, changed, reviewed)).toThrow('transcript_kind_invalid')
})
it('rejects newline insertion, free-form metadata, and an unrelated review hash', () => {
  for (const replacement of ['', '[name]', 'harmless\nExtra text']) {
    const changed = lines.map(l => ({ ...l }))
    changed[0].replacement = replacement
    expect(() => prepareReviewedTranscript(source, changed, reviewed)).toThrow()
  }
  expect(() => prepareReviewedTranscript(source, lines, { ...reviewed, sha256: '0'.repeat(64) })).toThrow(
    'transcript_review_changed',
  )
})
