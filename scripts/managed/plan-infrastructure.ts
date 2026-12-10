import { readFile, mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { infrastructurePlan } from './infrastructure'
async function main() {
  const [manifest, directory, ...extra] = process.argv.slice(2)
  if (!manifest || !directory || extra.length) throw new Error('plan_arguments_required')
  const plan = infrastructurePlan(
    JSON.parse(await readFile(manifest, 'utf8')),
    await readFile('wrangler.managed.staging.example.jsonc', 'utf8'),
    await readFile('wrangler.managed.ops.jsonc', 'utf8'),
  )
  await mkdir(directory, { mode: 0o700 }) // exclusive: never overwrite an earlier reviewed plan
  for (const [name, value] of [
    ['plan.json', plan],
    ['wrangler.managed.staging.jsonc', plan.appConfig],
    ['wrangler.managed.ops.staging.jsonc', plan.opsConfig],
    ['google-pubsub-alert.json', plan.pubsubAlert],
  ] as const) {
    await writeFile(join(directory, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx', mode: 0o600 })
  }
  console.log(
    JSON.stringify({
      event: 'infrastructure_plan_written',
      executionSupported: false,
      configurationIssues: plan.configurationIssues,
    }),
  )
}
main().catch(() => {
  console.error('infrastructure_plan_failed')
  process.exitCode = 1
})
