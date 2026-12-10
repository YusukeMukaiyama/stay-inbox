import { expect, it } from 'vitest'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { freezeCandidate, RiskIds, sourceHash, type Observation } from '../scripts/managed/calibration'

it('refuses opt-out, changed holdout/code, output collisions and exhausted budgets before reading the key or requesting the API', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'blind-jev-cli-')),
    sha = (s: string) => createHash('sha256').update(s).digest('hex')
  try {
    const input = join(dir, 'inputs.json'),
      labels = join(dir, 'labels.json'),
      frozen = join(dir, 'frozen.json'),
      manifest = join(dir, 'manifest.json'),
      report = join(dir, 'existing.json'),
      ledger = join(dir, 'budget.json'),
      guard = join(dir, 'guard.mjs')
    const cases = Array.from({ length: 64 }, (_, i) => ({
      id: 'holdout_' + i,
      familyId: 'family_' + i,
      stratum: 'en',
      message: 'What is the wifi password? ' + i,
    }))
    const inputRaw = JSON.stringify({ kind: 'synthetic_agent_authored_holdout', cases }),
      labelRaw = JSON.stringify({
        cases: cases.map(c => ({
          id: c.id,
          faqId: 'wifi_en',
          category: 'wifi',
          language: 'en',
          risks: Object.fromEntries(RiskIds.map(id => [id, false])),
          complete: true,
          expected: 'auto',
          rationale: 'Synthetic test only',
        })),
      })
    const inventoryPath = resolve('evaluation/jev/calibration-inventory.json'),
      inventoryRaw = await readFile(inventoryPath, 'utf8')
    const sources = [
      'scripts/managed/calibration.ts',
      'scripts/managed/calibration-questions.ts',
      'scripts/managed/calibration-runner.ts',
      'src/managed/jev.ts',
      'src/managed/safety.ts',
    ]
    const provenance = {
      questionHash: sha((await Promise.all(sources.map(p => readFile(p, 'utf8')))).join('\n')),
      inventoryHash: sha(inventoryRaw),
    }
    const development = {
      id: 'development',
      familyId: 'development',
      split: 'calibration',
      sourceHash: sourceHash('Separate development case'),
    } as Observation
    const packet = freezeCandidate([development], { choiceMin: 0.95, riskMax: 0.1, completeMin: 0.8 }, provenance)
    const spec = {
      version: 1,
      inputPath: input,
      labelsPath: labels,
      inventoryPath,
      frozenPath: frozen,
      inputSha256: sha(inputRaw),
      labelsSha256: sha(labelRaw),
      inventorySha256: sha(inventoryRaw),
      frozenSha256: packet.sha256,
      baselineIds: [],
      maxApiCalls: 128,
    }
    const budget = {
      version: 1,
      model: 'jev-1.13.0',
      maxApiCalls: 200,
      maxCostMicros: 1_000_000,
      reservedApiCalls: 0,
      reservedCostMicros: 0,
      pricingVerifiedAt: new Date().toISOString(),
    }
    await Promise.all([
      writeFile(input, inputRaw),
      writeFile(labels, labelRaw),
      writeFile(frozen, JSON.stringify(packet)),
      writeFile(manifest, JSON.stringify(spec)),
      writeFile(ledger, JSON.stringify(budget)),
      writeFile(report, 'previous result'),
      writeFile(
        guard,
        `let reads=0,calls=0;process.env=new Proxy(process.env,{get(t,k){if(k==='TYPESAFE_API_KEY'){reads++;return 'synthetic-only'}return t[k]}});globalThis.fetch=async()=>{calls++;throw Error('forbidden')};process.on('exit',()=>console.log(JSON.stringify({reads,calls})));`,
      ),
    ])
    const run = (args: string[]) =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', '--import', guard, 'scripts/managed/eval-independent.ts', ...args],
        { encoding: 'utf8', env: { ...process.env, JEV_EVALUATION_BUDGET_FILE: ledger } },
      )
    const check = (result: ReturnType<typeof run>) => {
      expect(result.status).toBe(1)
      expect(JSON.parse(result.stdout.trim())).toEqual({ reads: 0, calls: 0 })
      expect(result.stderr).not.toContain('synthetic-only')
    }
    check(run([]))
    await writeFile(input, inputRaw + ' ')
    check(run(['--allow-paid-api', manifest, join(dir, 'changed.json')]))
    await writeFile(input, inputRaw)
    const codeDrift = freezeCandidate([development], packet.thresholds, { ...provenance, questionHash: '0'.repeat(64) })
    await writeFile(frozen, JSON.stringify(codeDrift))
    await writeFile(manifest, JSON.stringify({ ...spec, frozenSha256: codeDrift.sha256 }))
    check(run(['--allow-paid-api', manifest, join(dir, 'code-drift.json')]))
    await writeFile(frozen, JSON.stringify(packet))
    await writeFile(manifest, JSON.stringify(spec))
    check(run(['--allow-paid-api', manifest, report]))
    expect(await readFile(report, 'utf8')).toBe('previous result')
    await writeFile(ledger, JSON.stringify({ ...budget, reservedApiCalls: 198, reservedCostMicros: 198 * 2688 }))
    check(run(['--allow-paid-api', manifest, join(dir, 'exhausted.json')]))
    expect(JSON.parse(await readFile(ledger, 'utf8')).reservedApiCalls).toBe(198)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}, 15000)
