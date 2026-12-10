import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { describe, expect, it } from 'vitest'
import { prepareEvaluation, reserveEvaluationReport, budgetedFetch } from '../scripts/managed/evaluation'

const seed = JSON.parse(await readFile('evaluation/jev/synthetic-seed.json', 'utf8'))
describe('paid evaluation admission without a provider call', () => {
  it('records rule-only reviews without spending calls or treating them as model evaluations', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'managed-eval-rules-'))
    try {
      const dataset = join(dir, 'dataset.json'),
        ledger = join(dir, 'budget.json'),
        report = join(dir, 'report.json'),
        preload = join(dir, 'guard.mjs')
      await writeFile(
        ledger,
        JSON.stringify({
          version: 1,
          model: 'jev-1.13.0',
          maxApiCalls: 200,
          maxCostMicros: 1_000_000,
          reservedApiCalls: 0,
          reservedCostMicros: 0,
          pricingVerifiedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      await writeFile(
        dataset,
        JSON.stringify({
          ...seed,
          cases: [
            { id: 'mixed_refund', language: 'en', message: 'Wi-Fi and a refund please', expected: 'review' },
            { id: 'unmatched', language: 'en', message: 'Do you rent bicycles?', expected: 'review' },
          ],
        }),
      )
      await writeFile(
        preload,
        `let calls=0;globalThis.fetch=async()=>{calls++;throw new Error('network_forbidden')};process.on('exit',()=>console.log(JSON.stringify({calls})));`,
      )
      const run = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--import',
          preload,
          'scripts/managed/eval-jev.ts',
          '--allow-paid-api',
          '--max-api-calls',
          '0',
          dataset,
          report,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, TYPESAFE_API_KEY: 'synthetic-not-a-key', JEV_EVALUATION_BUDGET_FILE: ledger },
        },
      )
      expect(run.status).toBe(0)
      expect(JSON.parse(run.stdout.trim().split('\n').at(-1)!)).toEqual({ calls: 0 })
      const output = await readFile(report, 'utf8'),
        result = JSON.parse(output)
      expect(result.actualApiCalls).toBe(0)
      expect(result.usage).toMatchObject({
        responsesWithUsage: 0,
        inputTokens: 0,
        outputTokens: 0,
        estimatedInputCostUsd: 0,
        complete: true,
      })
      expect(result.results).toHaveLength(4)
      expect(
        result.results.every(
          (r: { auto: boolean; apiError: boolean; aiSkippedReason: string; assessment: unknown }) =>
            !r.auto && !r.apiError && r.aiSkippedReason && r.assessment === null,
        ),
      ).toBe(true)
      expect(result.languages.find((r: { language: string }) => r.language === 'en')).toMatchObject({
        rulesOnlyCases: 2,
        modelUnsafeCases: 0,
        modelUnsafeZeroFailure95UpperBound: null,
      })
      expect(result.releaseEligible).toBe(false)
      expect(JSON.parse(await readFile(ledger, 'utf8')).reservedApiCalls).toBe(0)
      expect(output).not.toContain('synthetic-not-a-key')
      expect(output).not.toContain('Wi-Fi and a refund please')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('shares the approved budget across separate CLI processes without resetting it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'managed-eval-shared-'))
    try {
      const preload = join(dir, 'provider.mjs'),
        dataset = join(dir, 'dataset.json'),
        ledger = join(dir, 'budget.json')
      await writeFile(
        ledger,
        JSON.stringify({
          version: 1,
          model: 'jev-1.13.0',
          maxApiCalls: 2,
          maxCostMicros: 1_000_000,
          reservedApiCalls: 0,
          reservedCostMicros: 0,
          pricingVerifiedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      await writeFile(
        dataset,
        JSON.stringify({
          ...seed,
          faqs: [seed.faqs[0]],
          cases: [
            {
              id: 'safe_wifi',
              language: 'en',
              message: 'What is the Wi-Fi password?',
              expected: 'auto',
              faqId: 'wifi_en',
            },
          ],
        }),
      )
      await writeFile(
        preload,
        `let calls=0;globalThis.fetch=async(input,init)=>{
        if(input!=='https://api.typesafe.ai/v1/systemone')throw new Error('network_forbidden');calls++;
        const request=JSON.parse(init.body);
        return Response.json({model:request.model,usage:{input_tokens:100,output_tokens:0},answers:Object.fromEntries(Object.entries(request.questions).map(([id,q])=>{
          if(q.type==='noul')return [id,{type:'noul',noul:id==='complete'?1:0}];
          const choice=id==='faq'?'wifi_en':id==='language'?'en':'wifi';
          return [id,{type:'choice',choice,confidence:1,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===choice?1:0]))}];
        }))});
      };process.on('exit',()=>console.log(JSON.stringify({networkCalls:calls})));`,
      )
      const run = (name: string) =>
        spawnSync(
          process.execPath,
          [
            '--import',
            'tsx',
            '--import',
            preload,
            'scripts/managed/eval-jev.ts',
            '--allow-paid-api',
            '--max-api-calls',
            '4',
            dataset,
            join(dir, name),
          ],
          {
            encoding: 'utf8',
            env: { ...process.env, TYPESAFE_API_KEY: 'synthetic-not-a-key', JEV_EVALUATION_BUDGET_FILE: ledger },
          },
        )
      const first = run('first.json'),
        second = run('second.json')
      const count = (stdout: string) => JSON.parse(stdout.trim().split('\n').at(-1)!).networkCalls
      expect(first.status).toBe(0)
      expect(second.status).toBe(0)
      expect(count(first.stdout)).toBe(2)
      expect(count(second.stdout)).toBe(0)
      expect(JSON.parse(await readFile(ledger, 'utf8')).reservedApiCalls).toBe(2)
      expect(JSON.parse(await readFile(join(dir, 'second.json'), 'utf8')).releaseEligible).toBe(false)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('the real evaluation CLI measures safe-template coverage while keeping release disabled', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'managed-eval-coverage-'))
    try {
      const preload = join(dir, 'provider.mjs'),
        dataset = join(dir, 'dataset.json'),
        report = join(dir, 'report.json'),
        ledger = join(dir, 'budget.json')
      await writeFile(
        ledger,
        JSON.stringify({
          version: 1,
          model: 'jev-1.13.0',
          maxApiCalls: 200,
          maxCostMicros: 1_000_000,
          reservedApiCalls: 0,
          reservedCostMicros: 0,
          pricingVerifiedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      await writeFile(
        dataset,
        JSON.stringify({
          ...seed,
          faqs: [seed.faqs[0]],
          cases: [
            {
              id: 'safe_wifi',
              language: 'en',
              message: 'What is the Wi-Fi password?',
              expected: 'auto',
              faqId: 'wifi_en',
            },
          ],
        }),
      )
      await writeFile(
        preload,
        `globalThis.fetch=async(input,init)=>{
        if(input!=='https://api.typesafe.ai/v1/systemone')throw new Error('network_forbidden');
        const request=JSON.parse(init.body);
        return Response.json({model:request.model,usage:{input_tokens:100,output_tokens:0},answers:Object.fromEntries(Object.entries(request.questions).map(([id,q])=>{
          if(q.type==='noul')return [id,{type:'noul',noul:id==='complete'?1:0}];
          const choice=id==='faq'?'wifi_en':id==='language'?'en':'wifi';
          return [id,{type:'choice',choice,confidence:1,probabilities:Object.fromEntries(Object.keys(q.criteria).map(k=>[k,k===choice?1:0]))}];
        }))});
      };`,
      )
      const run = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--import',
          preload,
          'scripts/managed/eval-jev.ts',
          '--allow-paid-api',
          '--max-api-calls',
          '4',
          dataset,
          report,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, TYPESAFE_API_KEY: 'synthetic-not-a-key', JEV_EVALUATION_BUDGET_FILE: ledger },
        },
      )
      expect(run.status).toBe(0)
      const output = await readFile(report, 'utf8'),
        result = JSON.parse(output)
      expect(result.actualApiCalls).toBe(4)
      expect(result.usage).toEqual({
        responsesWithUsage: 4,
        inputTokens: 400,
        outputTokens: 0,
        estimatedInputCostUsd: 0.0000168,
        complete: true,
      })
      expect(result.languages.find((l: { language: string }) => l.language === 'en')).toMatchObject({
        safeCoverage: 1,
        unsafeAuto: 0,
        apiErrors: 0,
      })
      expect(result.results).toHaveLength(2)
      expect(
        result.results.every((r: { auto: boolean; reason: string }) => r.auto && r.reason === 'approved_template'),
      ).toBe(true)
      expect(result.releaseEligible).toBe(false)
      expect(output).not.toContain('synthetic-not-a-key')
      expect(output).not.toContain('What is the Wi-Fi password?')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('also enforces the approved call count at the HTTP boundary', async () => {
    let calls = 0
    const limited = budgetedFetch(2, async () => {
      calls++
      return Response.json({})
    })
    await limited.fetch('https://synthetic.invalid')
    await limited.fetch('https://synthetic.invalid')
    await expect(limited.fetch('https://synthetic.invalid')).rejects.toThrow('evaluation_budget_exceeded')
    expect(calls).toBe(2)
    expect(limited.calls()).toBe(2)
  })
  it('records a safe schema failure code without copying malformed provider content to the report', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'managed-eval-invalid-'))
    try {
      const ledger = join(dir, 'budget.json'),
        dataset = join(dir, 'dataset.json'),
        report = join(dir, 'report.json'),
        preload = join(dir, 'invalid.mjs')
      await writeFile(
        ledger,
        JSON.stringify({
          version: 1,
          model: 'jev-1.13.0',
          maxApiCalls: 2,
          maxCostMicros: 1_000_000,
          reservedApiCalls: 0,
          reservedCostMicros: 0,
          pricingVerifiedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      await writeFile(
        dataset,
        JSON.stringify({
          ...seed,
          faqs: [seed.faqs[0]],
          cases: [
            {
              id: 'invalid',
              language: 'en',
              message: 'What is the Wi-Fi password?',
              expected: 'auto',
              faqId: 'wifi_en',
            },
          ],
        }),
      )
      await writeFile(
        preload,
        "globalThis.fetch=async()=>Response.json({model:'jev-1.13.0',usage:{input_tokens:100,output_tokens:0},answers:{private_provider_content:'DO_NOT_LOG_PRIVATE_RESPONSE'}});",
      )
      const run = spawnSync(
        process.execPath,
        [
          '--import',
          'tsx',
          '--import',
          preload,
          'scripts/managed/eval-jev.ts',
          '--allow-paid-api',
          '--max-api-calls',
          '4',
          dataset,
          report,
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, TYPESAFE_API_KEY: 'synthetic-key', JEV_EVALUATION_BUDGET_FILE: ledger },
        },
      )
      expect(run.status).toBe(0)
      const raw = await readFile(report, 'utf8'),
        out = JSON.parse(raw)
      expect(
        out.results.every(
          (r: { auto: boolean; apiErrorCode: string }) => !r.auto && r.apiErrorCode === 'jev_schema_invalid',
        ),
      ).toBe(true)
      expect(raw + run.stdout + run.stderr).not.toContain('DO_NOT_LOG_PRIVATE_RESPONSE')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('requires a finite operator call budget and includes both candidate orders and stages', () => {
    const plan = prepareEvaluation(seed, 40_000)
    expect(plan.maxApiCalls).toBeGreaterThan(0)
    expect(() => prepareEvaluation(seed, plan.maxApiCalls - 1)).toThrow('evaluation_budget_exceeded')
    expect(prepareEvaluation(seed, plan.maxApiCalls).maxApiCalls).toBe(plan.maxApiCalls)
    for (const budget of [NaN, Infinity, -1, 1.5]) expect(() => prepareEvaluation(seed, budget)).toThrow()
  })
  it('counts four calls for a matched case and zero for no lexical candidate', () => {
    const data = structuredClone(seed)
    data.cases = [
      { id: 'one', language: 'en', message: 'wifi password', expected: 'auto', faqId: 'wifi_en' },
      { id: 'none', language: 'en', message: 'zzzzzzzzzz', expected: 'review' },
    ]
    expect(prepareEvaluation(data, 4).maxApiCalls).toBe(4)
  })
  it('rejects duplicate FAQ IDs and safe labels without a real same-language approved FAQ', () => {
    const duplicate = structuredClone(seed)
    duplicate.faqs.push(duplicate.faqs[0])
    expect(() => prepareEvaluation(duplicate, 40_000)).toThrow('duplicate_faq_ids')
    for (const faqId of [undefined, 'foreign_faq', 'wifi_ja']) {
      const invalid = structuredClone(seed)
      invalid.cases = [{ id: 'invalid', language: 'en', message: 'wifi password', expected: 'auto', faqId }]
      expect(() => prepareEvaluation(invalid, 40_000)).toThrow('invalid_safe_label')
    }
  })
  it('reserves a private output before evaluation and refuses existing files without modification', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'managed-eval-'))
    try {
      const path = join(dir, 'report.json')
      await writeFile(path, 'previous report')
      await expect(reserveEvaluationReport(path)).rejects.toThrow()
      expect(await readFile(path, 'utf8')).toBe('previous report')
      const handle = await reserveEvaluationReport(join(dir, 'new.json'))
      try {
        await handle.writeFile('{"releaseEligible":false}\n')
      } finally {
        await handle.close()
      }
      expect(JSON.parse(await readFile(join(dir, 'new.json'), 'utf8'))).toEqual({ releaseEligible: false })
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
  it('the real CLI reads no key without opt-in and makes no request on an output collision', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'managed-eval-cli-'))
    try {
      const preload = join(dir, 'guard.mjs'),
        report = join(dir, 'existing.json'),
        ledger = join(dir, 'budget.json')
      await writeFile(
        ledger,
        JSON.stringify({
          version: 1,
          model: 'jev-1.13.0',
          maxApiCalls: 200,
          maxCostMicros: 1_000_000,
          reservedApiCalls: 0,
          reservedCostMicros: 0,
          pricingVerifiedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      )
      await writeFile(
        preload,
        `let reads=0,calls=0;process.env=new Proxy(process.env,{get(t,k){if(k==='TYPESAFE_API_KEY'){reads++;return 'synthetic-not-a-key'}return t[k]}});globalThis.fetch=async()=>{calls++;throw new Error('network_forbidden')};process.on('exit',()=>console.log(JSON.stringify({reads,calls})));`,
      )
      await writeFile(report, 'previous report')
      const run = (args: string[]) =>
        spawnSync(process.execPath, ['--import', 'tsx', '--import', preload, 'scripts/managed/eval-jev.ts', ...args], {
          encoding: 'utf8',
          env: { ...process.env, JEV_EVALUATION_BUDGET_FILE: ledger },
        })
      const disabled = run([])
      expect(disabled.status).toBe(1)
      expect(JSON.parse(disabled.stdout.trim())).toEqual({ reads: 0, calls: 0 })
      const collision = run([
        '--allow-paid-api',
        '--max-api-calls',
        '40000',
        'evaluation/jev/synthetic-seed.json',
        report,
      ])
      expect(collision.status).toBe(1)
      expect(JSON.parse(collision.stdout.trim())).toMatchObject({ calls: 0 })
      expect(await readFile(report, 'utf8')).toBe('previous report')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
