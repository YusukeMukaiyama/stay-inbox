import { readFile } from 'node:fs/promises'
import { inspectOpsConfig } from './ops-config'
const report = inspectOpsConfig(await readFile('wrangler.managed.ops.jsonc', 'utf8'))
console.log(JSON.stringify(report))
if (report.issues.length) process.exitCode = 1
