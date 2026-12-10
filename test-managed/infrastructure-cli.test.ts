import { mkdtemp, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { expect, it } from 'vitest'

it('the real generator makes no network call, reads no API keys, and cannot overwrite a reviewed plan', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'managed-infra-'))
  try {
    const guard = join(dir, 'guard.mjs'),
      manifest = join(dir, 'manifest.json'),
      output = join(dir, 'plan')
    await writeFile(manifest, await readFile('infra.managed.example.json', 'utf8'))
    await writeFile(
      guard,
      `let keys=0,calls=0;process.env=new Proxy(process.env,{get(t,k){if(/TOKEN|SECRET|API_KEY/.test(String(k)))keys++;return t[k]}});globalThis.fetch=async()=>{calls++;throw new Error('network_disabled')};process.on('exit',()=>console.log(JSON.stringify({keys,calls})));`,
    )
    const run = () =>
      spawnSync(
        process.execPath,
        ['--import', 'tsx', '--import', guard, 'scripts/managed/plan-infrastructure.ts', manifest, output],
        { encoding: 'utf8' },
      )
    const first = run()
    expect(first.status).toBe(0)
    expect(JSON.parse(first.stdout.trim().split('\n').at(-1)!)).toEqual({ keys: 0, calls: 0 })
    const before = await readFile(join(output, 'plan.json'), 'utf8'),
      plan = JSON.parse(before)
    expect(plan.executionSupported).toBe(false)
    expect(plan.deploymentAuthorized).toBe(false)
    expect(plan.configurationIssues.length).toBeGreaterThan(0)
    const again = run()
    expect(again.status).toBe(1)
    expect(await readFile(join(output, 'plan.json'), 'utf8')).toBe(before)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
