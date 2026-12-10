import { readFile } from 'node:fs/promises'
import { inspectReleaseConfig } from './release-config'

async function main() {
  const [flag, path, ...extra] = process.argv.slice(2)
  if (!['--local', '--staging', '--staging-workers-dev'].includes(flag) || !path || extra.length)
    throw new Error('arguments_invalid')
  const source = await readFile(path, 'utf8')
  if (source.length > 100_000) throw new Error('config_too_large')
  const report = inspectReleaseConfig(
    source,
    flag === '--local' ? 'local' : flag === '--staging-workers-dev' ? 'staging-workers-dev' : 'staging',
  )
  // Never print the input path, config values, environment, or parser error excerpts.
  console.log(JSON.stringify({ event: 'managed_config_preflight', mode: flag.slice(2), ...report }))
  if (report.issues.length) process.exitCode = 1
}
main().catch(() => {
  console.error('managed_config_preflight_failed')
  process.exitCode = 1
})
