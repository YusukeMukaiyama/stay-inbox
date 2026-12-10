import { it, expect } from 'vitest'
import { verifyBenchmarkFreeze } from '../scripts/managed/benchmark-freeze'
const registration = 'frozen data registration'
const sources = { 'questions.ts': 'source-hash' }
const run = { pipeline: 'grounded', variant: 'v9', model: 'jev-1.13.0' }
const freeze = {
  version: 1,
  registrationSha256: '05adf7d7ef5b42c50df8373a57c90d346807e34c8ddf453164455b9dc3da1600',
  sourceSha256: sources,
  allowedRuns: [run],
}
it('requires the selected configuration and source hashes before opening a held-out set', () => {
  expect(() => verifyBenchmarkFreeze(freeze, registration, sources, run)).not.toThrow()
  expect(() => verifyBenchmarkFreeze(freeze, registration, { 'questions.ts': 'edited-after-selection' }, run)).toThrow()
  expect(() => verifyBenchmarkFreeze(freeze, registration, sources, { ...run, model: 'jev-latest' })).toThrow()
  expect(() => verifyBenchmarkFreeze(freeze, 'changed data registration', sources, run)).toThrow()
  expect(() => verifyBenchmarkFreeze({ ...freeze, sourceSha256: {} }, registration, sources, run)).toThrow()
})
