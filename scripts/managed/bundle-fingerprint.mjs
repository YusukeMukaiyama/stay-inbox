// Hash the minified Worker bundles so a mechanical refactor (format, move, rename)
// can prove that the shipped code did not change. Compare the output before and after.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'

const configs = process.argv.slice(2).length
  ? process.argv.slice(2)
  : ['wrangler.managed.jsonc', 'wrangler.managed.ops.jsonc']
const sha = data => createHash('sha256').update(data).digest('hex')
const walk = dir =>
  readdirSync(dir, { withFileTypes: true }).flatMap(e =>
    e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)],
  )

const result = {}
for (const config of configs) {
  const out = mkdtempSync(join(tmpdir(), 'bundle-fingerprint-'))
  try {
    execFileSync(
      'node_modules/.bin/wrangler',
      ['deploy', '--dry-run', '--minify', '--outdir', out, '--config', config],
      { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, WRANGLER_SEND_METRICS: 'false' } },
    )
    const files = Object.fromEntries(
      walk(out)
        .filter(f => /\.(m?js|wasm)$/.test(f))
        .sort()
        .map(f => [relative(out, f), sha(readFileSync(f))]),
    )
    result[config] = { files, combined: sha(JSON.stringify(files)) }
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}
console.log(JSON.stringify(result, null, 2))
