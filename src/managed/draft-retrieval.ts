import type { Faq } from './types'
export const DRAFT_RETRIEVAL_VERSION = 'managed-draft-retrieval-v10' as const
// Retrieval for the draft judgment only. The shared `candidates()` stays unchanged for the
// send judgment and for re-checking older evaluations. Retrieval only narrows which FAQs
// Jev may choose from; it never decides safety. English: Wi-Fi/check-in spellings, filler
// words, light stemming, one-letter typos in longer words and a few lodging synonyms.
// Japanese: content bigrams (with kanji or katakana) and a small synonym table.
const STOP = new Set([
  'a',
  'about',
  'all',
  'also',
  'am',
  'an',
  'and',
  'any',
  'are',
  'as',
  'at',
  'be',
  'been',
  'but',
  'by',
  'can',
  'could',
  'dear',
  'did',
  'do',
  'does',
  'during',
  'for',
  'from',
  'get',
  'got',
  'had',
  'has',
  'have',
  'hello',
  'hey',
  'hi',
  'how',
  'i',
  'if',
  'in',
  'into',
  'is',
  'it',
  'its',
  'just',
  'let',
  'll',
  'may',
  'me',
  'might',
  'my',
  'of',
  'ok',
  'okay',
  'on',
  'or',
  'our',
  'out',
  'own',
  'please',
  'pls',
  're',
  'should',
  'so',
  'some',
  'that',
  'the',
  'their',
  'them',
  'then',
  'there',
  'these',
  'they',
  'this',
  'to',
  'up',
  'us',
  've',
  'very',
  'was',
  'we',
  'were',
  'what',
  'when',
  'where',
  'which',
  'while',
  'who',
  'will',
  'with',
  'would',
  'you',
  'your',
  'thanks',
  'thank',
  'thx',
  'available',
  'possible',
  'house',
  'property',
  'place',
  'use',
])
const EN_SYNONYMS: [RegExp, string][] = [
  [/\b(?:garbage|trash)\b/g, 'rubbish'],
  [/\b(?:laundry|washer)\b/g, 'washing'],
  [/\blift\b/g, 'elevator'],
  [/\bcar[ -]?park\b/g, 'parking'],
  [/\bwaste\b/g, 'rubbish'],
  [/\btumble dryer\b/g, 'clothes dryer'],
  [/\b(?:cigarettes?|tobacco)\b/g, 'smoking'],
  [/\bsleeping (?:setup|arrangements?)\b/g, 'beds'],
  [/\bvacate\b/g, 'checkout'],
  [/\b(?:wireless|internet|ssid|passphrase)\b/g, 'wifi'],
]
const JA_SYNONYMS: [RegExp, string][] = [
  [/google\s*(?:maps?|マップ)|グーグルマップ/g, '地図'],
  [/ゴミ/g, 'ごみ'],
  [/車を(?:とめ|止め|置く)|停め|駐め|パーキング/g, '駐車'],
  [/タバコ|たばこ|煙草/g, '喫煙'],
  [/ネットフリックス|ネトフリ/g, 'netflix'],
  [/ワイファイ|無線(?:lan)?/g, 'wifi'],
  [/昇降機|エレベータ(?!ー)/g, 'エレベーター'],
  [/車置き?場/g, '駐車場'],
]
function stem(word: string): string {
  let w = word
  for (const [suffix, replacement] of [
    ['ies', 'y'],
    ['ing', ''],
    ['ed', ''],
    ['es', ''],
    ['s', ''],
  ] as const)
    if (w.endsWith(suffix) && w.length - suffix.length >= 3 && !(suffix === 's' && w.endsWith('ss'))) {
      w = w.slice(0, -suffix.length) + replacement
      break
    }
  return w.length > 3 && w.endsWith('e') ? w.slice(0, -1) : w
}
function retrievalTerms(value: string): string[] {
  let s = value.normalize('NFKC').toLowerCase()
  // A vehicle and a space together indicate a parking topic, not permission to park.
  if (/\b(?:car|vehicle)\b/.test(s) && /\b(?:spot|space)\b/.test(s)) s += ' parking'
  for (const [pattern, replacement] of [...JA_SYNONYMS, ...EN_SYNONYMS]) s = s.replace(pattern, replacement)
  s = s
    .replace(/\bwi[\s-]?fi\b/g, 'wifi')
    .replace(/\bcheck[\s-]?in\b/g, 'checkin')
    .replace(/\bcheck[\s-]?out\b/g, 'checkout')
  const english = (s.match(/[a-z0-9]{2,}/g) ?? []).filter(w => !STOP.has(w)).map(stem)
  const japanese = (s.match(/[\u3040-\u30ff\u3400-\u9fff]+/g) ?? [])
    .flatMap(run => Array.from({ length: Math.max(0, run.length - 1) }, (_, i) => run.slice(i, i + 2)))
    .filter(bigram => /[\u30a0-\u30ff\u3400-\u9fff]/.test(bigram) || bigram === 'ごみ')
  return [...new Set([...english, ...japanese, ...(s.match(/[瓶缶]/g) ?? [])])]
}
function oneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0,
    j = 0,
    edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
      continue
    }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else {
      i++
      j++
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}
export function draftCandidates(message: string, faqs: Faq[]): Faq[] {
  // Per-call inverted index: exact Japanese/English terms are O(1) lookups. Fuzzy
  // English matching runs once per unique vocabulary term, not once per FAQ pattern.
  // A query term scores a pattern only once, even if it matches several spellings.
  const index = new Map<string, number[]>(),
    english = new Map<number, Set<string>>(),
    owners: number[] = [],
    scores: number[] = []
  faqs.forEach((f, owner) =>
    f.patterns.forEach(pattern => {
      const id = owners.length
      owners.push(owner)
      scores.push(0)
      for (const term of retrievalTerms(pattern)) {
        const postings = index.get(term) ?? []
        postings.push(id)
        index.set(term, postings)
        if (term.length >= 5 && /^[a-z]+$/.test(term)) {
          const bucket = english.get(term.length) ?? new Set<string>()
          bucket.add(term)
          english.set(term.length, bucket)
        }
      }
    }),
  )
  for (const q of retrievalTerms(message)) {
    const matching = new Set<number>(index.get(q) ?? [])
    if (q.length >= 5 && /^[a-z]+$/.test(q))
      for (const length of [q.length - 1, q.length, q.length + 1])
        for (const term of english.get(length) ?? [])
          if (term !== q && oneEdit(q, term)) for (const id of index.get(term)!) matching.add(id)
    for (const id of matching) scores[id]++
  }
  const best = faqs.map(() => 0)
  scores.forEach((score, id) => {
    best[owners[id]] = Math.max(best[owners[id]], score)
  })
  return faqs
    .map((f, i) => ({ f, score: best[i] }))
    .filter(v => v.score > 0)
    .sort((a, b) => b.score - a.score || a.f.id.localeCompare(b.f.id))
    .slice(0, 5)
    .map(v => v.f)
}
