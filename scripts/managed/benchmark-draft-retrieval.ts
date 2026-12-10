import { performance } from 'node:perf_hooks'
import { draftCandidates as previous } from './draft-retrieval-v7-frozen'
import { draftCandidates as current } from '../../src/managed/draft-retrieval'
import type { Faq } from '../../src/managed/types'

// Synthetic local CPU comparison, not a Workers Free performance certification.
const patterns = [
  'Wi-Fi network name and password',
  'Private parking space at the house',
  'Elevator or lift in the building',
  'Washing machine and clothes dryer',
  'Number of beds and their sizes',
  'Sort rubbish and use the outdoor bin',
  'Netflix with your own account',
  'Standard checkin time',
  'Standard checkout time',
  'Indoor smoking rule',
]
const inventory = (n: number): Faq[] =>
  Array.from({ length: n }, (_, i) => ({
    id: 'faq_' + String(i).padStart(3, '0'),
    language: 'en',
    category: 'amenities',
    patterns: [patterns[i % patterns.length], patterns[(i + 1) % patterns.length]],
    template: 'Synthetic answer.',
    autoSendOk: false,
  }))
const profiles = [
  { name: 'small', faqs: inventory(26), query: 'Could you tell me the Wi-Fi name and password?' },
  {
    name: 'max_inventory',
    faqs: inventory(200),
    query: 'Private parking, washing machine and elevator information please.',
  },
  {
    name: 'long_context',
    faqs: inventory(200),
    query: (
      'An ordinary background sentence about the travel party and the apartment. '.repeat(35) +
      'What is the Wi-Fi name and password?'
    ).slice(0, 4000),
  },
]
const median = (values: number[]) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const output = []
for (const p of profiles) {
  const expected = previous(p.query, p.faqs).map(f => f.id),
    actual = current(p.query, p.faqs).map(f => f.id)
  if (JSON.stringify(expected) !== JSON.stringify(actual)) throw Error('retrieval_benchmark_ranking_changed')
  for (let i = 0; i < 3; i++) {
    previous(p.query, p.faqs)
    current(p.query, p.faqs)
  }
  const measure = (fn: typeof current) =>
    Array.from({ length: 15 }, () => {
      const start = performance.now()
      fn(p.query, p.faqs)
      return performance.now() - start
    })
  const old = measure(previous),
    next = measure(current)
  output.push({
    profile: p.name,
    faqCount: p.faqs.length,
    queryChars: p.query.length,
    rounds: 15,
    previousMedianMs: median(old),
    currentMedianMs: median(next),
    rankingEqual: true,
  })
}
console.log(JSON.stringify({ synthetic: true, apiCalls: 0, workerPerformanceVerified: false, profiles: output }))
