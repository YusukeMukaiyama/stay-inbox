import { createHash } from 'node:crypto'

export type TranscriptLine = { source: string; replacement: string; kind: 'keep' | 'metadata' }
export const transcriptHash = (text: string) => createHash('sha256').update(text).digest('hex')

// Exact line-by-line manifest for an individually reviewed notification. A
// generic redactor, guessed role boundary, or reviewed:true cannot authorize
// egress. Every line, including provider footers, must be accounted for.
export function prepareReviewedTranscript(
  source: string,
  lines: readonly TranscriptLine[],
  reviewed: { text: string; sha256: string },
) {
  const original = source.split('\n')
  if (!source.trim() || source.length > 8000 || lines.length !== original.length)
    throw Error('transcript_source_changed')
  for (let i = 0; i < original.length; i++) {
    const line = lines[i]
    if (line.kind !== 'keep' && line.kind !== 'metadata') throw Error('transcript_kind_invalid')
    if (line.source !== original[i] || /[\r\n]/.test(line.replacement)) throw Error('transcript_source_changed')
    if (line.kind === 'keep' && line.replacement !== line.source) throw Error('transcript_content_changed')
    // Metadata replacement never allows arbitrary text, silent deletion, or a
    // body rewrite. Whether a line is metadata is an explicit review decision.
    if (
      line.kind === 'metadata' &&
      !/^(?:\[(?:guest name|host name|listing title|reservation date|reservation time|guest count|provider postal address)\]|\[provider app name\]アプリをダウンロード。)$/.test(
        line.replacement,
      )
    )
      throw Error('transcript_metadata_invalid')
  }
  const text = lines.map(l => l.replacement).join('\n')
  if (text !== reviewed.text || transcriptHash(text) !== reviewed.sha256) throw Error('transcript_review_changed')
  if (!text.trim() || text.length > 4000) throw Error('transcript_context_invalid')
  return { text, sha256: reviewed.sha256, lineCount: original.length }
}
