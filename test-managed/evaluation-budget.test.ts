import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  persistentEvaluationFetch,
  reserveEvaluationAllocation,
  realMailEvaluationFetch,
  syntheticBenchmarkFetch,
} from '../scripts/managed/evaluation-budget'

const endpoint = 'https://api.typesafe.ai/v1/systemone'
const request: RequestInit = {
  method: 'POST',
  redirect: 'manual',
  body: JSON.stringify({ model: 'jev-1.13.0', state: 'Synthetic', questions: {} }),
}
async function fixture(overrides: Record<string, unknown> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'managed-eval-budget-')),
    path = join(dir, 'budget.json')
  await writeFile(
    path,
    JSON.stringify({
      version: 1,
      model: 'jev-1.13.0',
      maxApiCalls: 200,
      maxCostMicros: 1_000_000,
      reservedApiCalls: 0,
      reservedCostMicros: 0,
      pricingVerifiedAt: new Date().toISOString(),
      ...overrides,
    }),
    { mode: 0o600 },
  )
  return { path, remove: () => rm(dir, { recursive: true, force: true }) }
}

describe('persistent evaluation spending admission', () => {
  it('isolates the new real-mail campaign from the exhausted legacy and live allocation', async () => {
    const f = await fixture({ version: 2, campaign: 'real-mail-20261015', maxApiCalls: 700, maxCostMicros: 2000000 })
    let requests = 0
    const provider: typeof fetch = async () => {
      requests++
      return Response.json({})
    }
    try {
      await expect(persistentEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow()
      const api = realMailEvaluationFetch(f.path, provider)
      await api.fetch(endpoint, request)
      expect(await api.status()).toMatchObject({
        campaign: 'real-mail-20261015',
        reservedApiCalls: 1,
        reservedCostMicros: 2688,
      })
      await expect(reserveEvaluationAllocation(f.path, 1)).rejects.toThrow()
      expect(requests).toBe(1)
    } finally {
      await f.remove()
    }
    const old = await fixture({
      maxApiCalls: 530,
      maxCostMicros: 1500000,
      reservedApiCalls: 530,
      reservedCostMicros: 1424640,
    })
    try {
      await expect(realMailEvaluationFetch(old.path, provider).fetch(endpoint, request)).rejects.toThrow()
      expect(requests).toBe(1)
    } finally {
      await old.remove()
    }
  })
  it('counts a failed real-mail call durably and refuses campaign ceiling changes', async () => {
    const f = await fixture({
      version: 2,
      campaign: 'real-mail-20261015',
      maxApiCalls: 700,
      maxCostMicros: 2000000,
      reservedApiCalls: 699,
      reservedCostMicros: 699 * 2688,
    })
    let requests = 0
    const provider: typeof fetch = async () => {
      requests++
      throw Error('timeout')
    }
    try {
      await expect(realMailEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow('timeout')
      await expect(realMailEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow(
        'evaluation_total_budget_exceeded',
      )
      const spent = JSON.parse(await readFile(f.path, 'utf8'))
      expect(spent.reservedApiCalls).toBe(700)
      await writeFile(f.path, JSON.stringify({ ...spent, maxApiCalls: 701 }))
      await expect(realMailEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow()
      expect(requests).toBe(1)
    } finally {
      await f.remove()
    }
  })
  it('allocates the remaining 20 calls to cloud once, without HTTP or reviving capacity for local evaluation', async () => {
    const f = await fixture({
      maxApiCalls: 530,
      maxCostMicros: 1500000,
      reservedApiCalls: 510,
      reservedCostMicros: 1370880,
    })
    try {
      expect(await reserveEvaluationAllocation(f.path, 20)).toMatchObject({
        reservedApiCalls: 530,
        reservedCostMicros: 1424640,
      })
      await expect(reserveEvaluationAllocation(f.path, 1)).rejects.toThrow('evaluation_total_budget_exceeded')
      let requests = 0
      const api = persistentEvaluationFetch(f.path, async () => {
        requests++
        return Response.json({})
      })
      await expect(api.fetch(endpoint, request)).rejects.toThrow('evaluation_total_budget_exceeded')
      expect(requests).toBe(0)
    } finally {
      await f.remove()
    }
  })
  it('retains spent reservations when an operator explicitly authorizes the 530-call, 1.50-dollar ceiling', async () => {
    const f = await fixture({
      maxApiCalls: 530,
      maxCostMicros: 1500000,
      reservedApiCalls: 355,
      reservedCostMicros: 954240,
    })
    try {
      const api = persistentEvaluationFetch(f.path, async () => Response.json({}))
      await api.fetch(endpoint, request)
      expect(await api.status()).toMatchObject({
        maxApiCalls: 530,
        maxCostMicros: 1500000,
        reservedApiCalls: 356,
        reservedCostMicros: 956928,
      })
    } finally {
      await f.remove()
    }
  })
  it('uses an explicitly extended ledger without resetting spent calls or the one-dollar cost cap', async () => {
    const f = await fixture({ maxApiCalls: 370, reservedApiCalls: 198, reservedCostMicros: 532224 })
    try {
      const api = persistentEvaluationFetch(f.path, async () => Response.json({}))
      await api.fetch(endpoint, request)
      expect(await api.status()).toMatchObject({
        maxApiCalls: 370,
        reservedApiCalls: 199,
        reservedCostMicros: 534912,
        maxCostMicros: 1000000,
      })
    } finally {
      await f.remove()
    }
  })
  it('keeps failed attempts spent across restarts without automatic retries', async () => {
    const f = await fixture({ maxApiCalls: 1 })
    let calls = 0
    const provider: typeof fetch = async () => {
      calls++
      throw new Error('synthetic_timeout')
    }
    try {
      await expect(persistentEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow(
        'synthetic_timeout',
      )
      await expect(persistentEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow(
        'evaluation_total_budget_exceeded',
      )
      expect(calls).toBe(1)
      expect(JSON.parse(await readFile(f.path, 'utf8'))).toMatchObject({
        reservedApiCalls: 1,
        reservedCostMicros: 2688,
      })
    } finally {
      await f.remove()
    }
  })
  it('reserves the maximum context cost before calling, even for a tiny request', async () => {
    const f = await fixture({ maxCostMicros: 3000 })
    let calls = 0
    try {
      const api = persistentEvaluationFetch(f.path, async () => {
        calls++
        return Response.json({})
      })
      await api.fetch(endpoint, request)
      await expect(api.fetch(endpoint, request)).rejects.toThrow('evaluation_total_budget_exceeded')
      expect(calls).toBe(1)
      expect((await api.status()).reservedCostMicros).toBeLessThanOrEqual(3000)
    } finally {
      await f.remove()
    }
  })
  it('lets at most one competing process reserve the final slot', async () => {
    const f = await fixture({ maxApiCalls: 1 })
    let calls = 0
    try {
      const provider: typeof fetch = async () => {
        calls++
        return Response.json({})
      }
      const a = persistentEvaluationFetch(f.path, provider),
        b = persistentEvaluationFetch(f.path, provider)
      const outcomes = await Promise.allSettled([a.fetch(endpoint, request), b.fetch(endpoint, request)])
      expect(outcomes.filter(v => v.status === 'fulfilled')).toHaveLength(1)
      expect(calls).toBe(1)
      expect((await a.status()).reservedApiCalls).toBe(1)
    } finally {
      await f.remove()
    }
  })
  it('makes no request for missing, corrupted, exhausted or stale pricing ledgers', async () => {
    const f = await fixture()
    let calls = 0
    const provider: typeof fetch = async () => {
      calls++
      return Response.json({})
    }
    try {
      const missing = f.path + '.missing'
      await expect(persistentEvaluationFetch(missing, provider).fetch(endpoint, request)).rejects.toThrow()
      const baseline = JSON.parse(await readFile(f.path, 'utf8'))
      for (const content of [
        'not JSON',
        JSON.stringify({ ...baseline, reservedApiCalls: 1, reservedCostMicros: 0 }),
        JSON.stringify({ ...baseline, reservedApiCalls: 200, reservedCostMicros: 537600 }),
        JSON.stringify({ ...baseline, pricingVerifiedAt: '2020-01-01T00:00:00.000Z' }),
      ]) {
        await writeFile(f.path, content)
        await expect(persistentEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow()
        expect(await readFile(f.path, 'utf8')).toBe(content)
      }
      expect(calls).toBe(0)
    } finally {
      await f.remove()
    }
  })
  it('fails closed on a leftover lock rather than resetting reservations after a crash', async () => {
    const f = await fixture()
    let calls = 0
    try {
      await writeFile(f.path + '.lock', '')
      const api = persistentEvaluationFetch(f.path, async () => {
        calls++
        return Response.json({})
      })
      await expect(api.fetch(endpoint, request)).rejects.toThrow()
      expect(calls).toBe(0)
      expect((await api.status()).reservedApiCalls).toBe(0)
    } finally {
      await f.remove()
    }
  })
  it('does not transmit credentials to other endpoints or follow redirects or unpinned models', async () => {
    const f = await fixture()
    let calls = 0
    try {
      const api = persistentEvaluationFetch(f.path, async () => {
        calls++
        return Response.json({})
      })
      await expect(api.fetch('https://synthetic.invalid', request)).rejects.toThrow()
      await expect(api.fetch(endpoint, { ...request, redirect: 'follow' })).rejects.toThrow()
      await expect(api.fetch(endpoint, { ...request, body: JSON.stringify({ model: 'jev-latest' }) })).rejects.toThrow()
      expect(calls).toBe(0)
      expect((await api.status()).reservedApiCalls).toBe(0)
    } finally {
      await f.remove()
    }
  })
})

describe('isolated large synthetic benchmark budget', () => {
  it('allows both pinned models only in the newly approved campaign, without reviving older ledgers', async () => {
    const f = await fixture()
    let calls = 0
    const baseline = JSON.parse(await readFile(f.path, 'utf8'))
    const ledger = {
      ...baseline,
      version: 3,
      campaign: 'synthetic-20261015',
      models: ['jev-1.13.0', 'jev-1.14.0'],
      maxApiCalls: 2600,
      maxCostMicros: 7000000,
    }
    delete ledger.model
    await writeFile(f.path, JSON.stringify(ledger))
    try {
      const provider: typeof fetch = async () => {
          calls++
          return Response.json({})
        },
        api = syntheticBenchmarkFetch(f.path, provider)
      await expect(realMailEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow()
      await expect(persistentEvaluationFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow()
      await api.fetch(endpoint, request)
      await api.fetch(endpoint, { ...request, body: JSON.stringify({ model: 'jev-1.14.0' }) })
      await expect(
        api.fetch(endpoint, { ...request, body: JSON.stringify({ model: 'jev-preview' }) }),
      ).rejects.toThrow()
      expect(calls).toBe(2)
      expect(await api.status()).toMatchObject({ reservedApiCalls: 2, reservedCostMicros: 5376 })
    } finally {
      await f.remove()
    }
  })
  // The cap was raised once, on explicit approval, from 2600 attempts / 7 USD for the v6 holdout.
  it('counts the last failed comparison attempt and cannot exceed 2820 attempts after restart', async () => {
    const f = await fixture()
    let calls = 0
    const ledger = {
      version: 3,
      campaign: 'synthetic-20261015',
      models: ['jev-1.13.0', 'jev-1.14.0'],
      maxApiCalls: 2820,
      maxCostMicros: 7600000,
      reservedApiCalls: 2819,
      reservedCostMicros: 2819 * 2688,
      pricingVerifiedAt: new Date().toISOString(),
    }
    await writeFile(f.path, JSON.stringify(ledger))
    try {
      const provider: typeof fetch = async () => {
        calls++
        throw Error('synthetic_timeout')
      }
      await expect(syntheticBenchmarkFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow(
        'synthetic_timeout',
      )
      await expect(syntheticBenchmarkFetch(f.path, provider).fetch(endpoint, request)).rejects.toThrow(
        'evaluation_total_budget_exceeded',
      )
      expect(calls).toBe(1)
      expect(JSON.parse(await readFile(f.path, 'utf8')).reservedApiCalls).toBe(2820)
    } finally {
      await f.remove()
    }
  })
  it.each([
    [2821, 7600000],
    [2820, 7600001],
  ])(
    'refuses a ledger whose own limits exceed the approved cap (%i attempts, %i micros)',
    async (maxApiCalls, maxCostMicros) => {
      const f = await fixture()
      let calls = 0
      await writeFile(
        f.path,
        JSON.stringify({
          version: 3,
          campaign: 'synthetic-20261015',
          models: ['jev-1.13.0', 'jev-1.14.0'],
          maxApiCalls,
          maxCostMicros,
          reservedApiCalls: 0,
          reservedCostMicros: 0,
          pricingVerifiedAt: new Date().toISOString(),
        }),
      )
      try {
        await expect(
          syntheticBenchmarkFetch(f.path, async () => {
            calls++
            return Response.json({})
          }).fetch(endpoint, request),
        ).rejects.toThrow()
        expect(calls).toBe(0)
      } finally {
        await f.remove()
      }
    },
  )
})
